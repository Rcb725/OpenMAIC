# OpenMAIC for Windows

This directory packages the existing OpenMAIC server as a Windows desktop application. The installed app opens its own window and starts the local OpenMAIC and PostgreSQL containers when needed.

## Requirements

- Windows 10 or later, x64.
- Docker Desktop installed and able to run Linux containers.
- The first launch needs enough disk space for the bundled images and Docker data.

## Build

Run these commands from this directory:

    npm install
    npm run prepare-resources
    npm run dist

The prepare-resources command exports the locally built OpenMAIC image and the PostgreSQL image into resources/runtime/images. Those archives are intentionally ignored by Git because they are build artifacts. The dist command writes the NSIS installer to release.

For a faster unpacked build, use npm run dist:dir.

## Runtime data

The app stores its Compose files, database password, instance secret, and openmaic.yml in Electron's user-data directory. On Windows this is normally %APPDATA%\OpenMAIC\runtime.

Course data remains in the Docker volumes openmaic_openmaic-data and openmaic_openmaic-postgres. When the desktop window closes, the app stops only the OpenMAIC containers and keeps their volumes. This releases the local service and database memory while preserving courses, settings, and generated media. Uninstalling the application also keeps these volumes unless they are removed separately.

The application checks whether OpenMAIC is already healthy before starting Docker. This lets it reuse an existing local server without reloading images or restarting the database. The **资源** menu controls the shutdown policy. By default, the app stops its local stack on exit. It also stops Docker Desktop only when this launch started Docker and no other containers are running. If another Docker project is active, Docker remains running. Turn either option off when a generation should continue in the background after the window closes.

The local stack uses about 260 MiB while OpenMAIC is running. Docker Desktop, WSL, and Electron also have their own baseline memory cost, so closing the window is the most effective way to release memory when OpenMAIC is not in use. The full server and PostgreSQL data model still require Docker; this desktop build does not replace them with an in-process database.

Model providers can be configured in the app under Settings. Editing %APPDATA%\OpenMAIC\runtime\openmaic.yml is also supported; restart the app after changing it.

The Windows build enables the system's built-in speech synthesis and dictation as defaults only while those capabilities are still unconfigured. This lets generated courses speak through the installed Windows voice and lets the microphone button use Windows dictation without an additional API key. Choosing a managed speech provider in Settings replaces the corresponding default. If Windows has no dictation engine for the selected language, install the language speech pack from Windows Settings.

## Troubleshooting

The app writes startup diagnostics to %APPDATA%\OpenMAIC\openmaic-desktop.log. Shutdown preferences are stored in %APPDATA%\OpenMAIC\desktop-settings.json. If Docker Desktop is not running, the startup screen waits for it and offers a retry button.
