'use strict';

const { app, BrowserWindow, Menu, ipcMain, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  normalizeDesktopSettings,
  shouldStopDockerDesktop,
  shouldStopLocalStack,
} = require('./resource-policy');

const APP_NAME = 'OpenMAIC';
const SERVER_ORIGIN = 'http://127.0.0.1:3000';
const HEALTH_URL = SERVER_ORIGIN + '/api/health';
const COMPOSE_PROJECT = 'openmaic';
const APP_IMAGE = 'openmaic-openmaic:latest';
const POSTGRES_IMAGE = 'postgres:16-alpine';
const MODEL_CONFIG_URL = SERVER_ORIGIN + '/api/model-config';
const DESKTOP_SPEECH_PROVIDERS = {
  tts: { providerId: 'browser-native-tts', preset: 'browser-native-tts' },
  asr: { providerId: 'browser-native', preset: 'browser-native' },
};

app.setName(APP_NAME);

let mainWindow = null;
let bootstrapPromise = null;
const desktopSpeechSessions = new Map();
function desktopSettingsPath() {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}

const desktopSettings = loadDesktopSettings();
let launchedDockerDesktop = false;
let localStackStartedByApp = false;
let shutdownPromise = null;
let shutdownComplete = false;
let cleanupStarted = false;

function loadDesktopSettings() {
  try {
    return normalizeDesktopSettings(JSON.parse(fs.readFileSync(desktopSettingsPath(), 'utf8')));
  } catch {
    return normalizeDesktopSettings();
  }
}

function saveDesktopSettings() {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(desktopSettingsPath(), JSON.stringify(desktopSettings, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

async function runDockerDesktopCommand(command, timeoutMs) {
  return runDocker(['desktop', command], { timeoutMs: timeoutMs || 30000 });
}

async function dockerHasRunningContainers() {
  try {
    const result = await runDocker(['ps', '-q'], { timeoutMs: 10000 });
    return result.stdout.trim().length > 0;
  } catch {
    return true;
  }
}

async function releaseLocalResources(options) {
  const force = !!(options && options.force);
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    if (!localStackStartedByApp && !launchedDockerDesktop && !force) return;
    if (!(await dockerIsReady())) return;

    const runtime = runtimeRoot();
    const composeFile = path.join(runtime, 'docker-compose.yml');
    if (
      shouldStopLocalStack({
        force,
        settings: desktopSettings,
        stackOwnedByDesktop: localStackStartedByApp,
      }) &&
      fs.existsSync(composeFile)
    ) {
      try {
        await runDocker(
          ['compose', '-p', COMPOSE_PROJECT, '-f', composeFile, 'stop', 'openmaic', 'postgres'],
          { cwd: runtime, timeoutMs: 60000 },
        );
        log('local OpenMAIC stack stopped');
      } catch (error) {
        log('could not stop local OpenMAIC stack', error && error.message ? error.message : error);
      }
    }

    if (
      shouldStopDockerDesktop({
        settings: desktopSettings,
        launchedByDesktop: launchedDockerDesktop,
        otherContainersRunning: await dockerHasRunningContainers(),
      })
    ) {
      try {
        await runDockerDesktopCommand('stop', 60000);
        log('Docker Desktop stopped after OpenMAIC exit');
      } catch (error) {
        log('could not stop Docker Desktop', error && error.message ? error.message : error);
      }
    }
  })().finally(() => {
    shutdownPromise = null;
  });
  return shutdownPromise;
}

async function prepareForExit() {
  if (cleanupStarted) return;
  cleanupStarted = true;
  try {
    await releaseLocalResources();
  } finally {
    shutdownComplete = true;
    app.quit();
  }
}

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
    path.join(
      process.env.ProgramFiles || 'C:\\Program Files',
      'Docker',
      'Docker',
      'resources',
      'bin',
      'docker.exe',
    ),
    path.join(process.env.LOCALAPPDATA || '', 'Docker', 'resources', 'bin', 'docker.exe'),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || 'docker';
}

function dockerDesktopBinary() {
  const candidates = [
    path.join(
      process.env.ProgramFiles || 'C:\\Program Files',
      'Docker',
      'Docker',
      'Docker Desktop.exe',
    ),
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

  sendStatus({
    state: 'working',
    status: '正在启动 Docker Desktop…',
    detail: '首次启动可能需要几十秒。',
  });
  try {
    launchedDockerDesktop = true;
    try {
      await runDockerDesktopCommand('start', 30000);
    } catch {
      // Older Docker Desktop versions do not expose the desktop CLI.
      const child = spawn(desktop, [], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch (error) {
    launchedDockerDesktop = false;
    throw new Error('无法启动 Docker Desktop：' + error.message);
  }

  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    await delay(3000);
    if (await dockerIsReady()) return;
  }
  throw new Error(
    'Docker Desktop 没有在预期时间内就绪。请确认 Docker Desktop 已完成启动，然后点击“重试”。',
  );
}

function requestJson(url, timeoutMs, options) {
  const wait = timeoutMs || 3000;
  const settings = options || {};
  return new Promise((resolve, reject) => {
    const headers = settings.body
      ? { 'Content-Type': 'application/json', ...(settings.headers || {}) }
      : settings.headers;
    const request = http.request(
      url,
      { method: settings.method || 'GET', headers, timeout: wait },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body = (body + chunk).slice(-200000);
        });
        response.on('end', () => {
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error('HTTP ' + response.statusCode));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('请求超时')));
    request.on('error', reject);
    if (settings.body) request.write(JSON.stringify(settings.body));
    request.end();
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

/**
 * A fresh desktop installation has no speech providers. Enable the platform's
 * own speech only when the user has never configured that capability; an
 * explicit provider, a deliberately disabled slot, or a locked slot wins.
 */
async function enableDesktopSpeechDefaults() {
  let view;
  try {
    view = await requestJson(MODEL_CONFIG_URL, 10000);
  } catch (error) {
    log('desktop speech defaults were not read', error && error.message ? error.message : error);
    return;
  }
  if (!view || typeof view.revision !== 'number' || !Array.isArray(view.slots)) return;

  const apply = async (change) => {
    view = await requestJson(MODEL_CONFIG_URL, 10000, {
      method: 'PUT',
      body: { revision: view.revision, change },
    });
  };

  try {
    for (const slotId of ['tts', 'asr']) {
      const provider = DESKTOP_SPEECH_PROVIDERS[slotId];
      const slot = view.slots.find((entry) => entry.slot === slotId);
      if (!slot || slot.locked || slot.source?.kind !== 'unconfigured') continue;
      if (!view.providers?.some((entry) => entry.id === provider.providerId)) {
        await apply({ kind: 'provider', id: provider.providerId, preset: provider.preset });
      }
      const current = view.slots.find((entry) => entry.slot === slotId);
      if (!current || current.locked || current.source?.kind !== 'unconfigured') continue;
      await apply({ kind: 'slots', set: { [slotId]: provider.providerId } });
      log('enabled desktop speech default', slotId, provider.providerId);
    }
  } catch (error) {
    // Speech is optional; an older server or a restricted deployment must not
    // stop the desktop application from opening.
    log('desktop speech defaults were not applied', error && error.message ? error.message : error);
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
      'PERSISTENCE_POSTGRES_PASSWORD=' +
        password +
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
  sendStatus({
    state: 'working',
    status: '正在导入 ' + tag + '…',
    detail: '仅首次启动需要，请稍候。',
  });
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
    [
      'compose',
      '-p',
      COMPOSE_PROJECT,
      '-f',
      path.join(runtime, 'docker-compose.yml'),
      'up',
      '-d',
      '--no-build',
    ],
    { cwd: runtime, timeoutMs: 300000 },
  );
  localStackStartedByApp = true;

  // PostgreSQL initializes its role password only for an empty data directory.
  // A reinstall can therefore pair a new .env password with an existing volume.
  // Verify the saved password first. Healthy installs avoid a needless database
  // query and application restart; only a reinstall with mismatched credentials
  // needs the role to be reconciled.
  const password = configuredPostgresPassword(runtime);
  const compose = [
    'compose',
    '-p',
    COMPOSE_PROJECT,
    '-f',
    path.join(runtime, 'docker-compose.yml'),
  ];
  try {
    await runDocker(
      [
        ...compose,
        'exec',
        '-T',
        '-e',
        'PGPASSWORD=' + password,
        'postgres',
        'psql',
        '-h',
        '127.0.0.1',
        '-U',
        'openmaic',
        '-d',
        'openmaic',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'SELECT 1;',
      ],
      { cwd: runtime, timeoutMs: 30000 },
    );
  } catch {
    await runDocker(
      [
        ...compose,
        'exec',
        '-T',
        '-e',
        'PGPASSWORD=' + password,
        'postgres',
        'psql',
        '-h',
        '127.0.0.1',
        '-U',
        'openmaic',
        '-d',
        'openmaic',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        "ALTER ROLE openmaic WITH PASSWORD '" + password + "';",
      ],
      { cwd: runtime, timeoutMs: 30000 },
    );
    await runDocker([...compose, 'restart', 'openmaic'], {
      cwd: runtime,
      timeoutMs: 60000,
    });
  }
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
  throw new Error(
    'OpenMAIC 服务未能在 3 分钟内就绪。请打开 Docker Desktop 查看容器状态，或点击“重试”。',
  );
}

async function loadApplication() {
  sendStatus({ state: 'ready', status: '正在打开 OpenMAIC…', detail: '' });
  await mainWindow.loadURL(SERVER_ORIGIN);
}

function desktopSpeechScript() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'speech', 'windows-speech.ps1')
    : path.join(__dirname, 'scripts', 'windows-speech.ps1');
}

function powershellBinary() {
  return path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function trustedDesktopRequest(event) {
  const url = event.senderFrame && event.senderFrame.url;
  return !!url && url.indexOf(SERVER_ORIGIN) === 0;
}

function startDesktopSpeech(language) {
  if (desktopSpeechSessions.size > 0) {
    throw new Error('Windows 语音识别已经在运行。');
  }
  const script = desktopSpeechScript();
  if (!fs.existsSync(script)) throw new Error('桌面应用缺少 Windows 语音识别组件。');

  const id = crypto.randomUUID();
  const child = spawn(
    powershellBinary(),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-Language',
      language || 'zh-CN',
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const session = {
    id,
    child,
    closeTimer: null,
    text: '',
    error: '',
    started: false,
    stdout: '',
    stderr: '',
    resolveStarted: null,
    rejectStarted: null,
    closedPromise: null,
    resolveClosed: null,
  };
  session.closedPromise = new Promise((resolve) => {
    session.resolveClosed = resolve;
  });
  const startedPromise = new Promise((resolve, reject) => {
    session.resolveStarted = resolve;
    session.rejectStarted = reject;
  });

  const acceptLines = (chunk) => {
    session.stdout += chunk;
    const lines = session.stdout.split(/\r?\n/);
    session.stdout = lines.pop() || '';
    for (const line of lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.type === 'started' && !session.started) {
        session.started = true;
        session.resolveStarted({ sessionId: id, engine: 'windows' });
      } else if (message.type === 'result' && typeof message.text === 'string') {
        session.text += message.text;
      } else if (message.type === 'error') {
        session.error =
          typeof message.message === 'string' ? message.message : 'Windows 语音识别失败。';
        if (!session.started) session.rejectStarted(new Error(session.error));
      }
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', acceptLines);
  child.stderr.on('data', (chunk) => {
    session.stderr = (session.stderr + chunk).slice(-4000);
  });
  child.on('error', (error) => {
    session.error = error.message;
    if (!session.started) session.rejectStarted(error);
  });
  child.on('close', (code) => {
    if (session.stdout.trim()) acceptLines('\n');
    if (!session.started) {
      session.rejectStarted(
        new Error(
          session.error ||
            session.stderr.trim() ||
            'Windows 语音识别没有启动（退出码 ' + code + '）。',
        ),
      );
    }
    // Let any final stdout chunks reach acceptLines before the result is read.
    session.closeTimer = setTimeout(() => closeDesktopSpeech(session), 100);
  });

  const timeout = setTimeout(() => {
    if (session.started) return;
    session.error = 'Windows 语音识别启动超时。';
    session.rejectStarted(new Error(session.error));
    try {
      child.kill();
    } catch {
      // The process may already have exited.
    }
  }, 10000);
  void startedPromise.finally(() => clearTimeout(timeout));
  desktopSpeechSessions.set(id, session);
  return startedPromise;
}

/**
 * The recognizer writes its protocol to stdout. A child that exits on its own
 * (for example when Windows ends a dictation session) must not leave the
 * renderer's promise pending until the user tries to stop it again.
 */
function closeDesktopSpeech(session) {
  if (session.closeTimer) {
    clearTimeout(session.closeTimer);
    session.closeTimer = null;
  }
  session.resolveClosed();
  desktopSpeechSessions.delete(session.id);
}

async function stopDesktopSpeech(id) {
  const session = desktopSpeechSessions.get(id);
  if (!session) return { text: '' };
  try {
    session.child.kill();
  } catch {
    // A recognizer that already ended needs no signal.
  }
  await session.closedPromise;
  return {
    text: session.text,
    ...(session.error ? { error: session.error } : {}),
  };
}

function cancelDesktopSpeech(id) {
  const session = desktopSpeechSessions.get(id);
  if (!session) return;
  try {
    session.child.kill();
  } catch {
    // Cancellation is best effort when the process has already stopped.
  }
}

async function bootstrap() {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    try {
      log('bootstrap started');
      sendStatus({ state: 'working', status: '正在检查 OpenMAIC 服务…', detail: '' });
      if (await serverIsHealthy()) {
        log('existing server is healthy');
        await enableDesktopSpeechDefaults();
        await loadApplication();
        return;
      }

      sendStatus({ state: 'working', status: '正在检查 Docker Desktop…', detail: '' });
      await ensureDocker();

      const runtime = await prepareRuntime();
      await ensureImages();
      sendStatus({ state: 'working', status: '正在启动应用和数据库…', detail: '' });
      await startContainers(runtime);
      await waitForServer();
      log('server is healthy');
      await enableDesktopSpeechDefaults();
      await loadApplication();
    } catch (error) {
      log('bootstrap failed', error && error.stack ? error.stack : error);
      let message = error && error.message ? error.message : String(error);
      if (
        /cannot connect to the docker daemon|failed to connect to the docker api|dockerdesktoplinuxengine/i.test(
          message,
        )
      ) {
        message =
          'Docker Desktop 没有运行或尚未完成启动。\n\n请打开 Docker Desktop，等待它显示 Running，然后点击“重试”。';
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

  webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || validatedURL.indexOf(SERVER_ORIGIN) !== 0) return;
      log('page load failed', errorCode, errorDescription, validatedURL);
      void mainWindow.loadFile(path.join(__dirname, 'loading.html')).then(() => {
        sendStatus({
          state: 'error',
          status: '页面加载失败',
          message:
            (errorDescription || '无法打开 OpenMAIC') + '（' + errorCode + '）\n\n请点击“重试”。',
        });
      });
    },
  );
}

function installApplicationMenu() {
  const resourceMenu = {
    label: '资源',
    submenu: [
      {
        label: '退出时停止本地服务',
        type: 'checkbox',
        checked: desktopSettings.stopLocalStackOnExit,
        click(item) {
          desktopSettings.stopLocalStackOnExit = item.checked;
          saveDesktopSettings();
        },
      },
      {
        label: '退出时关闭本次启动的 Docker Desktop',
        type: 'checkbox',
        checked: desktopSettings.quitDockerIfStartedByApp,
        click(item) {
          desktopSettings.quitDockerIfStartedByApp = item.checked;
          saveDesktopSettings();
        },
      },
      { type: 'separator' },
      {
        label: '停止本地服务并释放内存',
        click() {
          void releaseLocalResources({ force: true });
        },
      },
    ],
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([resourceMenu]));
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
    installApplicationMenu();
    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        const trusted = details.requestingUrl && details.requestingUrl.indexOf(SERVER_ORIGIN) === 0;
        callback(
          trusted && ['media', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission),
        );
      },
    );
    ipcMain.handle('desktop-speech:start', (event, options) => {
      if (!trustedDesktopRequest(event)) throw new Error('Speech request refused.');
      return startDesktopSpeech(
        options && typeof options.language === 'string' ? options.language : '',
      );
    });
    ipcMain.handle('desktop-speech:stop', (event, sessionId) => {
      if (!trustedDesktopRequest(event) || typeof sessionId !== 'string') {
        throw new Error('Speech request refused.');
      }
      return stopDesktopSpeech(sessionId);
    });
    ipcMain.handle('desktop-speech:cancel', (event, sessionId) => {
      if (!trustedDesktopRequest(event) || typeof sessionId !== 'string') return false;
      cancelDesktopSpeech(sessionId);
      return true;
    });
    ipcMain.on('retry-bootstrap', () => {
      if (bootstrapPromise) return;
      if (mainWindow)
        void mainWindow.loadFile(path.join(__dirname, 'loading.html')).then(() => bootstrap());
    });
    createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    void prepareForExit();
  });
  app.on('window-all-closed', () => {
    void prepareForExit();
  });
}
