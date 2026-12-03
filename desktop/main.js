'use strict';

const { app, BrowserWindow, Menu, ipcMain, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const APP_NAME = 'OpenMAIC';
const SERVER_ORIGIN = 'http://127.0.0.1:3000';
const HEALTH_URL = SERVER_ORIGIN + '/api/health';
const COMPOSE_PROJECT = 'openmaic';
const APP_IMAGE = 'openmaic-openmaic:latest';
const POSTGRES_IMAGE = 'postgres:16-alpine';

let mainWindow = null;
let bootstrapPromise = null;

app.setName(APP_NAME);

function log() {
  const parts = Array.prototype.slice.call(arguments);
  const line = new Date().toISOString() + ' ' + parts.map(String).join(' ') + '\n';
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.appendFileSync(path.join(app.getPath('userData'), 'openmaic-desktop.log'), line);
  } catch {
    // Logging must never prevent the app from starting.
  }
  process.stdout.write(line);
}

function sendStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('bootstrap-status', payload);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resourceRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'runtime')
    : path.join(__dirname, 'resources', 'runtime');
}

function runtimeRoot() {
  return path.join(app.getPath('userData'), 'runtime');
}

function dockerBinary() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Docker', 'resources', 'bin', 'docker.exe'),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || 'docker';
}

function dockerDesktopBinary() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Docker', 'Docker Desktop.exe'),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

function runDocker(args, options) {
  const settings = options || {};
  const timeoutMs = settings.timeoutMs || 120000;
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    let child;

    try {
      child = spawn(dockerBinary(), args, {
        cwd: settings.cwd,
        env: process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The child may have exited between the timeout and kill.
      }
      finish(new Error('Docker 命令超过 ' + Math.round(timeoutMs / 1000) + ' 秒未完成。'));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-2000000);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000000);
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) {
        finish(null, { stdout, stderr });
        return;
      }
      const message = stderr.trim() || stdout.trim() || 'Docker 退出码：' + code;
      finish(new Error(message));
    });
  });
}

async function dockerIsReady() {
  try {
    await runDocker(['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 10000 });
    return true;
  } catch {
    return false;
  }
}

async function ensureDocker() {
  if (await dockerIsReady()) return;

  const desktop = dockerDesktopBinary();
  if (!desktop) {
    throw new Error(
      '未检测到 Docker Desktop。\n\n' +
        'OpenMAIC 桌面版需要 Docker Desktop 来运行本地服务和数据库。\n' +
        '请先从 https://www.docker.com/products/docker-desktop/ 安装 Docker Desktop，然后点击“重试”。',
    );
  }

  sendStatus({ state: 'working', status: '正在启动 Docker Desktop…', detail: '首次启动可能需要几十秒。' });
  try {
    const child = spawn(desktop, [], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (error) {
    throw new Error('无法启动 Docker Desktop：' + error.message);
  }

  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    await delay(3000);
    if (await dockerIsReady()) return;
  }
  throw new Error('Docker Desktop 没有在预期时间内就绪。请确认 Docker Desktop 已完成启动，然后点击“重试”。');
}

function requestJson(url, timeoutMs) {
  const wait = timeoutMs || 3000;
  return new Promise((resolve, reject) => {
    const request = http.get(url, { timeout: wait }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body = (body + chunk).slice(-200000);
      });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error('HTTP ' + response.statusCode));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('请求超时')));
    request.on('error', reject);
  });
}

async function serverIsHealthy() {
  try {
    const health = await requestJson(HEALTH_URL);
    return health && health.success === true && health.status === 'ok';
  } catch {
    return false;
  }
}

function randomAlphaNumeric(byteLength) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.randomBytes(byteLength);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

async function existingPostgresPassword() {
  try {
    const result = await runDocker(
      ['inspect', 'openmaic-postgres-1', '--format', '{{json .Config.Env}}'],
      { timeoutMs: 10000 },
    );
    const environment = JSON.parse(result.stdout.trim());
    const entry = environment.find((item) => item.indexOf('POSTGRES_PASSWORD=') === 0);
    return entry ? entry.slice('POSTGRES_PASSWORD='.length) : null;
  } catch {
    return null;
  }
}

function writeIfMissing(file, content) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
  }
}

async function prepareRuntime() {
  const source = resourceRoot();
  const target = runtimeRoot();
  fs.mkdirSync(target, { recursive: true });

  const composeSource = path.join(source, 'docker-compose.yml');
  const defaultsSource = path.join(source, 'docker-compose.defaults.env');
  const modelsSource = path.join(source, 'openmaic.yml');
  for (const file of [composeSource, defaultsSource, modelsSource]) {
    if (!fs.existsSync(file)) {
      throw new Error('桌面应用缺少运行文件：' + file);
    }
  }

  fs.copyFileSync(composeSource, path.join(target, 'docker-compose.yml'));
  fs.copyFileSync(defaultsSource, path.join(target, 'docker-compose.defaults.env'));
  writeIfMissing(path.join(target, 'openmaic.yml'), fs.readFileSync(modelsSource));

  const envPath = path.join(target, '.env');
  if (!fs.existsSync(envPath)) {
    const existingPassword = await existingPostgresPassword();
    const password = existingPassword || randomAlphaNumeric(32);
    fs.writeFileSync(
      envPath,
      'PERSISTENCE_POSTGRES_PASSWORD=' + password +
        '\nOPENMAIC_PORT=3000\nOPENMAIC_PUBLISH_ADDRESS=127.0.0.1\n',
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  writeIfMissing(
    path.join(target, '.env.local'),
    [
      'OPENMAIC_SECRET_KEY=' + crypto.randomBytes(32).toString('base64'),
      'OPENAI_API_KEY=',
      'ANTHROPIC_API_KEY=',
      'DEEPSEEK_API_KEY=',
      'MINIMAX_API_KEY=',
      '',
    ].join('\n'),
  );

  return target;
}

async function ensureImage(tag, archivePath) {
  try {
    await runDocker(['image', 'inspect', tag], { timeoutMs: 15000 });
    return;
  } catch {
    // The image will be imported below.
  }
  if (!fs.existsSync(archivePath)) {
    throw new Error('缺少应用镜像文件：' + archivePath);
  }
  sendStatus({ state: 'working', status: '正在导入 ' + tag + '…', detail: '仅首次启动需要，请稍候。' });
  await runDocker(['load', '-i', archivePath], { timeoutMs: 900000 });
}

async function ensureImages() {
  const images = path.join(resourceRoot(), 'images');
  await ensureImage(APP_IMAGE, path.join(images, 'openmaic.tar'));
  await ensureImage(POSTGRES_IMAGE, path.join(images, 'postgres.tar'));
}

function configuredPostgresPassword(runtime) {
  const content = fs.readFileSync(path.join(runtime, '.env'), 'utf8');
  const match = content.match(/^PERSISTENCE_POSTGRES_PASSWORD=([A-Za-z0-9]+)$/m);
  if (!match) {
    throw new Error('桌面版数据库配置中的 PERSISTENCE_POSTGRES_PASSWORD 缺失或格式无效。');
  }
  return match[1];
}

async function startContainers(runtime) {
  await runDocker(
    ['compose', '-p', COMPOSE_PROJECT, '-f', path.join(runtime, 'docker-compose.yml'), 'up', '-d', '--no-build'],
    { cwd: runtime, timeoutMs: 300000 },
  );

  // PostgreSQL initializes its role password only for an empty data directory.
  // A reinstall can therefore pair a new .env password with an existing volume.
  // Reconcile the role before the application starts so settings and persistence
  // keep working across reinstalls and upgrades.
  const password = configuredPostgresPassword(runtime);
  await runDocker(
    [
      'compose', '-p', COMPOSE_PROJECT, '-f', path.join(runtime, 'docker-compose.yml'),
      'exec', '-T', '-e', 'PGPASSWORD=' + password,
      'postgres', 'psql', '-h', '127.0.0.1', '-U', 'openmaic', '-d', 'openmaic',
      '-v', 'ON_ERROR_STOP=1', '-c', 'ALTER ROLE openmaic WITH PASSWORD \'' + password + '\';',
    ],
    { cwd: runtime, timeoutMs: 30000 },
  );
  await runDocker(
    ['compose', '-p', COMPOSE_PROJECT, '-f', path.join(runtime, 'docker-compose.yml'), 'restart', 'openmaic'],
    { cwd: runtime, timeoutMs: 60000 },
  );
}

async function waitForServer() {
  const deadline = Date.now() + 180000;
  let attempt = 0;
  while (Date.now() < deadline) {
    if (await serverIsHealthy()) return;
    attempt += 1;
    sendStatus({
      state: 'working',
      status: '正在启动本地服务…',
      detail: attempt > 20 ? '数据库迁移或容器初始化仍在进行。' : '正在等待应用和数据库就绪。',
    });
    await delay(2000);
  }
  throw new Error('OpenMAIC 服务未能在 3 分钟内就绪。请打开 Docker Desktop 查看容器状态，或点击“重试”。');
}

async function loadApplication() {
  sendStatus({ state: 'ready', status: '正在打开 OpenMAIC…', detail: '' });
  await mainWindow.loadURL(SERVER_ORIGIN);
}

async function bootstrap() {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    try {
      log('bootstrap started');
      sendStatus({ state: 'working', status: '正在检查 Docker Desktop…', detail: '' });
      await ensureDocker();

      sendStatus({ state: 'working', status: '正在检查 OpenMAIC 服务…', detail: '' });
      if (await serverIsHealthy()) {
        log('existing server is healthy');
        await loadApplication();
        return;
      }

      const runtime = await prepareRuntime();
      await ensureImages();
      sendStatus({ state: 'working', status: '正在启动应用和数据库…', detail: '' });
      await startContainers(runtime);
      await waitForServer();
      log('server is healthy');
      await loadApplication();
    } catch (error) {
      log('bootstrap failed', error && error.stack ? error.stack : error);
      let message = error && error.message ? error.message : String(error);
      if (/cannot connect to the docker daemon|failed to connect to the docker api|dockerdesktoplinuxengine/i.test(message)) {
        message = 'Docker Desktop 没有运行或尚未完成启动。\n\n请打开 Docker Desktop，等待它显示 Running，然后点击“重试”。';
      }
      sendStatus({ state: 'error', status: 'OpenMAIC 启动失败', message });
    } finally {
      bootstrapPromise = null;
    }
  })();
  return bootstrapPromise;
}

function configureWebContents(webContents) {
  webContents.setWindowOpenHandler((result) => {
    const url = result.url;
    if (url.indexOf(SERVER_ORIGIN) === 0) return { action: 'allow' };
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  webContents.on('will-navigate', (event, url) => {
    if (url.indexOf(SERVER_ORIGIN) === 0) return;
    event.preventDefault();
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  });

  webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || validatedURL.indexOf(SERVER_ORIGIN) !== 0) return;
    log('page load failed', errorCode, errorDescription, validatedURL);
    void mainWindow.loadFile(path.join(__dirname, 'loading.html')).then(() => {
      sendStatus({
        state: 'error',
        status: '页面加载失败',
        message: (errorDescription || '无法打开 OpenMAIC') + '（' + errorCode + '）\n\n请点击“重试”。',
      });
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 980,
    minHeight: 660,
    show: false,
    backgroundColor: '#f6f5fb',
    title: APP_NAME,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  configureWebContents(mainWindow.webContents);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  void mainWindow.loadFile(path.join(__dirname, 'loading.html')).then(() => bootstrap());
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const trusted = details.requestingUrl && details.requestingUrl.indexOf(SERVER_ORIGIN) === 0;
      callback(trusted && ['media', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission));
    });
    ipcMain.on('retry-bootstrap', () => {
      if (bootstrapPromise) return;
      if (mainWindow) void mainWindow.loadFile(path.join(__dirname, 'loading.html')).then(() => bootstrap());
    });
    createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => app.quit());
}
