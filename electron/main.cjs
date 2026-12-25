const { app, BrowserWindow, globalShortcut, ipcMain, dialog, session, desktopCapturer, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const net = require('net');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const { spawn, exec } = require('child_process');

// Single-instance lock prevents competing processes on APO pipe / remote port / library.json
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

// Lazy-loaded heavy modules (saves ~1s on cold startup!)
let _autoUpdater = null;
let _remoteServer = null;
let _msEdgeModule = null;

function getRemoteServer() {
  if (!_remoteServer) {
    _remoteServer = require('./remoteServer.cjs');
  }
  return _remoteServer;
}

function getMsEdgeModule() {
  if (!_msEdgeModule) {
    try {
      _msEdgeModule = require('msedge-tts');
    } catch (e) {
      console.warn('[TTS] MsEdgeTTS not loaded:', e.message);
      _msEdgeModule = { MsEdgeTTS: null, OUTPUT_FORMAT: null };
    }
  }
  return _msEdgeModule;
}

function toBuffer(input) {
  if (!input) return Buffer.alloc(0);
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (Array.isArray(input)) return Buffer.from(input);
  return Buffer.alloc(0);
}

// ==========================================
// ZERO-DELAY MANDATORY AUTO-UPDATER
// ==========================================
const UPDATE_REPO = 'ZIOTI/FreePad';
const LATEST_YML_URL = `https://github.com/${UPDATE_REPO}/releases/latest/download/latest.yml`;
const RELEASES_API_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/tags/`;
const SHOULD_CHECK_UPDATES = app.isPackaged || process.env.FREEPAD_FORCE_UPDATE_CHECK === '1';
const FOCUS_RECHECK_COOLDOWN_MS = 5 * 60 * 1000;

let mainWindow = null;
let hotkeysRegistered = false;
let inFlightUpdateCheck = null;
let autoUpdaterCheckStarted = false;
let autoInstallTimer = null;
let lastFocusCheckAt = 0;
let isQuittingForUpdate = false;
let backgroundRetryTimer = null;

let updateState = {
  status: SHOULD_CHECK_UPDATES ? 'checking' : 'up-to-date', // 'checking' | 'available' | 'downloading' | 'downloaded' | 'error' | 'up-to-date' | 'offline'
  mandatory: false,
  checked: !SHOULD_CHECK_UPDATES,
  currentVersion: app.getVersion(),
  version: null,
  releaseName: '',
  releaseNotes: '',
  downloadUrl: '',
  progress: null,
  error: null,
  installAt: null
};

function compareSemver(remote, current) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const [core, pre = ''] = clean.split('-', 2);
    const parts = core.split('.').map((n) => parseInt(n, 10) || 0);
    return { parts: [parts[0] || 0, parts[1] || 0, parts[2] || 0], pre };
  };
  const a = parse(remote);
  const b = parse(current);
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] > b.parts[i]) return 1;
    if (a.parts[i] < b.parts[i]) return -1;
  }
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  if (a.pre && b.pre) {
    if (a.pre > b.pre) return 1;
    if (a.pre < b.pre) return -1;
  }
  return 0;
}

function parseLatestYml(text) {
  if (!text || typeof text !== 'string') return {};
  const versionMatch = text.match(/^\s*version:\s*['"]?([^\s'"]+)['"]?/m);
  const pathMatch = text.match(/^\s*path:\s*['"]?([^\r\n'"]+)['"]?/m);
  const urlMatch = text.match(/^\s*-\s*url:\s*['"]?([^\r\n'"]+)['"]?/m);
  return {
    version: versionMatch ? versionMatch[1].trim() : null,
    fileName: (pathMatch ? pathMatch[1] : (urlMatch ? urlMatch[1] : '')).trim() || null
  };
}

function isUpdateLocked() {
  return updateState.mandatory && updateState.status !== 'up-to-date' && updateState.status !== 'offline';
}

function emitUpdateState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-state', updateState);
  }
}

function stopBackgroundHotkeys() {
  try {
    globalShortcut.unregisterAll();
  } catch (e) {}
  hotkeysRegistered = false;
}

function clearAutoInstallTimer() {
  if (autoInstallTimer) {
    clearTimeout(autoInstallTimer);
    autoInstallTimer = null;
  }
}

function performQuitAndInstall() {
  if (isQuittingForUpdate) return;
  isQuittingForUpdate = true;
  clearAutoInstallTimer();
  stopBackgroundHotkeys();
  stopNativeLoopbackStream();
  closeWarmEdgeTts();
  try {
    if (_remoteServer) _remoteServer.stopRemoteServer();
  } catch (e) {}
  try {
    if (apoBridgeProcess) {
      sendApoCommand('EXIT').catch(() => {});
      apoBridgeProcess.kill();
    }
  } catch (e) {}
  try {
    getAutoUpdater().quitAndInstall(true, true);
  } catch (err) {
    isQuittingForUpdate = false;
    updateState = {
      ...updateState,
      status: 'error',
      error: err?.message || "Impossible de lancer l'installation automatique."
    };
    emitUpdateState();
  }
}

function scheduleAutoInstall(delayMs = 2500) {
  clearAutoInstallTimer();
  updateState = {
    ...updateState,
    status: 'downloaded',
    progress: { percent: 100, bytesPerSecond: 0, transferred: 0, total: 0 },
    error: null,
    installAt: Date.now() + delayMs
  };
  emitUpdateState();
  autoInstallTimer = setTimeout(() => {
    performQuitAndInstall();
  }, delayMs);
}

function getAutoUpdater() {
  if (_autoUpdater) return _autoUpdater;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = {
    info: (msg) => console.log('[AutoUpdater]', msg),
    warn: (msg) => console.warn('[AutoUpdater]', msg),
    error: (msg) => console.error('[AutoUpdater]', msg)
  };

  autoUpdater.on('update-available', (info) => {
    console.log('[AutoUpdater] Update available:', info.version);
    const notesStr = typeof info.releaseNotes === 'string'
      ? info.releaseNotes
      : Array.isArray(info.releaseNotes)
        ? info.releaseNotes.map((n) => n?.note || '').filter(Boolean).join('\n')
        : '';

    lockForMandatoryUpdate({
      version: info.version,
      releaseName: info.releaseName || updateState.releaseName || `FreePad v${info.version}`,
      releaseNotes: notesStr || updateState.releaseNotes || '',
      downloadUrl: updateState.downloadUrl || `https://github.com/${UPDATE_REPO}/releases/latest/download/FreePad-Setup-${info.version}.exe`
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-available', info);
    }
  });

  autoUpdater.on('update-not-available', (info) => {
    console.log('[AutoUpdater] App is up to date.');
    if (!updateState.mandatory) {
      updateState = {
        ...updateState,
        status: 'up-to-date',
        mandatory: false,
        checked: true,
        version: app.getVersion(),
        error: null
      };
      emitUpdateState();
      ensureGlobalHotkeysRegistered();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-not-available', info);
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    updateState = {
      ...updateState,
      status: 'downloading',
      mandatory: true,
      error: null,
      progress: {
        percent: Math.round(progressObj.percent || 0),
        bytesPerSecond: progressObj.bytesPerSecond || 0,
        transferred: progressObj.transferred || 0,
        total: progressObj.total || 0
      }
    };
    emitUpdateState();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-progress', progressObj);
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log('[AutoUpdater] Update downloaded successfully');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-downloaded', info);
    }
    scheduleAutoInstall(2500);
  });

  autoUpdater.on('error', (err) => {
    const msg = err ? err.message : 'Erreur de vérification';
    console.warn('[AutoUpdater] Error:', msg);
    autoUpdaterCheckStarted = false;
    if (updateState.mandatory && updateState.status !== 'downloaded') {
      updateState = {
        ...updateState,
        status: 'error',
        error: msg
      };
      emitUpdateState();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-error', msg);
    }
  });

  _autoUpdater = autoUpdater;
  return _autoUpdater;
}

async function fetchReleaseNotes(version) {
  try {
    const resp = await fetch(`${RELEASES_API_URL}v${encodeURIComponent(version)}`, {
      headers: {
        'Accept': 'application/vnd.github+json',
        'User-Agent': `FreePad/${app.getVersion()}`
      },
      signal: AbortSignal.timeout(3500)
    });
    if (!resp.ok) return;
    const data = await resp.json();
    if (!updateState.mandatory || updateState.version !== version) return;
    updateState = {
      ...updateState,
      releaseName: data.name || updateState.releaseName,
      releaseNotes: data.body || updateState.releaseNotes
    };
    emitUpdateState();
  } catch (e) {
    // Non-critical metadata
  }
}

function triggerAutoUpdaterCheckAndDownload() {
  if (autoUpdaterCheckStarted || updateState.status === 'downloaded') return;
  autoUpdaterCheckStarted = true;
  if (updateState.status !== 'downloading') {
    updateState = { ...updateState, status: 'downloading', error: null };
    emitUpdateState();
  }
  setImmediate(async () => {
    try {
      const updater = getAutoUpdater();
      const res = await updater.checkForUpdates();
      if (res?.updateInfo && compareSemver(res.updateInfo.version, app.getVersion()) > 0 && updateState.status !== 'downloaded') {
        try {
          if (res.downloadPromise) {
            await res.downloadPromise;
          } else {
            await updater.downloadUpdate();
          }
        } catch (dlErr) {
          if (updateState.status !== 'downloaded' && updateState.status !== 'error') {
            autoUpdaterCheckStarted = false;
            updateState = {
              ...updateState,
              status: 'error',
              error: dlErr?.message || 'Échec du téléchargement automatique.'
            };
            emitUpdateState();
          }
        }
      }
    } catch (err) {
      autoUpdaterCheckStarted = false;
      if (updateState.mandatory && updateState.status !== 'downloaded') {
        updateState = {
          ...updateState,
          status: 'error',
          error: err?.message || 'Impossible de contacter le serveur de mise à jour.'
        };
        emitUpdateState();
      }
    }
  });
}

function lockForMandatoryUpdate({ version, releaseName, releaseNotes, downloadUrl }) {
  const alreadyProgressed = updateState.status === 'downloading' || updateState.status === 'downloaded';
  updateState = {
    ...updateState,
    mandatory: true,
    checked: true,
    version: version || updateState.version,
    releaseName: releaseName || updateState.releaseName || `FreePad v${version}`,
    releaseNotes: releaseNotes || updateState.releaseNotes || '',
    downloadUrl: downloadUrl || updateState.downloadUrl,
    status: alreadyProgressed ? updateState.status : 'downloading',
    error: null
  };
  stopBackgroundHotkeys();
  emitUpdateState();
  triggerAutoUpdaterCheckAndDownload();
}

function checkForUpdatesFast({ isStartup = false, manual = false } = {}) {
  if (!SHOULD_CHECK_UPDATES) {
    updateState = {
      ...updateState,
      status: 'up-to-date',
      mandatory: false,
      checked: true,
      version: app.getVersion()
    };
    return Promise.resolve({ success: true, upToDate: true, skippedDev: true, version: app.getVersion() });
  }

  if (isUpdateLocked()) {
    if (updateState.status === 'error') {
      autoUpdaterCheckStarted = false;
      triggerAutoUpdaterCheckAndDownload();
    }
    return Promise.resolve({
      success: true,
      updateAvailable: true,
      mandatory: true,
      version: updateState.version
    });
  }

  if (inFlightUpdateCheck) return inFlightUpdateCheck;

  if (isStartup || manual) {
    updateState = { ...updateState, status: isStartup ? 'checking' : updateState.status, error: null };
  }

  inFlightUpdateCheck = (async () => {
    try {
      const resp = await fetch(`${LATEST_YML_URL}?t=${Date.now()}`, {
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'User-Agent': `FreePad/${app.getVersion()}`
        },
        signal: AbortSignal.timeout(4000)
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ymlText = await resp.text();
      const parsed = parseLatestYml(ymlText);
      const currentVersion = app.getVersion();

      if (parsed.version && compareSemver(parsed.version, currentVersion) > 0) {
        const assetFile = parsed.fileName || `FreePad-Setup-${parsed.version}.exe`;
        const downloadUrl = `https://github.com/${UPDATE_REPO}/releases/latest/download/${encodeURIComponent(assetFile)}`;
        console.log(`[AutoUpdater] Instant check detected update v${parsed.version} (current v${currentVersion})`);
        lockForMandatoryUpdate({
          version: parsed.version,
          releaseName: `FreePad v${parsed.version}`,
          releaseNotes: '',
          downloadUrl
        });
        fetchReleaseNotes(parsed.version).catch(() => {});
        return { success: true, updateAvailable: true, mandatory: true, version: parsed.version };
      }

      updateState = {
        ...updateState,
        status: 'up-to-date',
        mandatory: false,
        checked: true,
        currentVersion,
        version: currentVersion,
        error: null,
        progress: null
      };
      emitUpdateState();
      ensureGlobalHotkeysRegistered();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-not-available', { version: currentVersion });
      }
      return { success: true, updateAvailable: false, upToDate: true, version: currentVersion };
    } catch (err) {
      console.log('[AutoUpdater] Instant check skipped/offline:', err?.message || err);
      if (isStartup) {
        updateState = {
          ...updateState,
          status: 'offline',
          mandatory: false,
          checked: true,
          error: null
        };
        emitUpdateState();
        ensureGlobalHotkeysRegistered();
        // Retry once quietly in background if network came online right after boot
        if (!backgroundRetryTimer) {
          backgroundRetryTimer = setTimeout(() => {
            backgroundRetryTimer = null;
            if (!isUpdateLocked()) {
              checkForUpdatesFast({ isStartup: false, manual: false }).catch(() => {});
            }
          }, 15000);
        }
      }
      return { success: false, error: err?.message || 'Serveur inaccessible' };
    } finally {
      inFlightUpdateCheck = null;
    }
  })();

  return inFlightUpdateCheck;
}

// Kick off instant update check at t=0ms (overlaps with Chromium boot!)
const startupUpdateCheckPromise = checkForUpdatesFast({ isStartup: true });

// Audio & Performance switches for background soundboard operation and zero CORS restrictions
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-web-security');
app.commandLine.appendSwitch('allow-file-access-from-files');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('enable-features', 'AudioServiceOutOfProcess');
app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox');

function createWindow() {
  const iconPath = path.join(__dirname, '../public/icon.png');

  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 850,
    minHeight: 600,
    title: 'FreePad — Ultimate Soundboard',
    backgroundColor: '#080a10',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false, // allow local audio file playback
      backgroundThrottling: false // Keep audio mixing 100% active when minimized or in-game
    },
    autoHideMenuBar: true
  });

  // Always sync current update state as soon as the renderer finishes loading (zero race condition)
  mainWindow.webContents.on('did-finish-load', () => {
    emitUpdateState();
  });

  // Re-check for mandatory updates when returning to the app (5-minute cooldown)
  mainWindow.on('focus', () => {
    if (!SHOULD_CHECK_UPDATES || isUpdateLocked()) return;
    const now = Date.now();
    if (now - lastFocusCheckAt > FOCUS_RECHECK_COOLDOWN_MS) {
      lastFocusCheckAt = now;
      checkForUpdatesFast({ isStartup: false, manual: false }).catch(() => {});
    }
  });

  const indexPath = path.join(__dirname, '../dist/index.html');
  if (process.env.VITE_DEV === 'true') {
    mainWindow.loadURL('http://localhost:5173').catch(() => {
      if (fs.existsSync(indexPath)) {
        mainWindow.loadFile(indexPath);
      }
    });
  } else if (fs.existsSync(indexPath)) {
    mainWindow.loadFile(indexPath);
  } else {
    mainWindow.loadURL('http://localhost:5173').catch(() => {});
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// Global hotkeys registration from UI
ipcMain.handle('register-global-hotkey', (event, { soundId, hotkey }) => {
  if (isUpdateLocked()) {
    return { success: false, error: 'Mise à jour obligatoire requise' };
  }
  try {
    // Convert format if needed: e.g. "Ctrl + Alt + 1" to "CommandOrControl+Alt+1"
    const electronKey = hotkey
      .replace(/Ctrl/g, 'CommandOrControl')
      .replace(/Win/g, 'Super')
      .replace(/ \+ /g, '+');

    const success = globalShortcut.register(electronKey, () => {
      if (isUpdateLocked()) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('trigger-sound-hotkey', soundId);
      }
    });
    return { success };
  } catch (err) {
    console.error('Failed to register shortcut:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('unregister-all-hotkeys', () => {
  globalShortcut.unregisterAll();
  return true;
});

// Native file picker
ipcMain.handle('open-audio-dialog', async () => {
  if (!mainWindow) return [];
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Fichiers Audio', extensions: ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'wma'] },
      { name: 'Soundpad Soundlist (.spl)', extensions: ['spl', 'xml'] },
      { name: 'Tous les fichiers', extensions: ['*'] }
    ]
  });
  return result.filePaths || [];
});

// Persist locally imported audio files inside userData/sounds/library
ipcMain.handle('save-local-sound', async (event, { sourcePath, fileName, bytes, base64Data }) => {
  try {
    const libDir = path.join(app.getPath('userData'), 'sounds', 'library');
    if (!fs.existsSync(libDir)) {
      fs.mkdirSync(libDir, { recursive: true });
    }

    // If sourcePath is already stored inside FreePad's library folder, reuse it directly
    if (sourcePath && fs.existsSync(sourcePath)) {
      const resolvedSrc = path.resolve(sourcePath);
      const resolvedLib = path.resolve(libDir);
      if (resolvedSrc.startsWith(resolvedLib + path.sep)) {
        return { success: true, filePath: resolvedSrc };
      }
    }

    const rawName = fileName || (sourcePath ? path.basename(sourcePath) : 'sound.mp3');
    const ext = path.extname(rawName) || '.mp3';
    const base = path.basename(rawName, ext)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .slice(0, 36) || 'sound';
    const uniqueName = `${base}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
    const destPath = path.join(libDir, uniqueName);

    if (sourcePath && fs.existsSync(sourcePath)) {
      fs.copyFileSync(sourcePath, destPath);
      return { success: true, filePath: destPath };
    }

    if (bytes) {
      const buf = toBuffer(bytes);
      if (buf.length > 0) {
        await fsp.writeFile(destPath, buf);
        return { success: true, filePath: destPath };
      }
    }

    if (base64Data) {
      await fsp.writeFile(destPath, Buffer.from(base64Data, 'base64'));
      return { success: true, filePath: destPath };
    }

    return { success: false, error: 'Aucune donnée audio valide fournie' };
  } catch (err) {
    console.error('save-local-sound error:', err.message);
    return { success: false, error: err.message };
  }
});

// Unlimited persistent library storage on disk (avoids Chromium 5MB localStorage quota)
let librarySaveInFlight = false;
let pendingLibraryPayload = null;

async function flushLibrarySaveQueue() {
  if (librarySaveInFlight) return;
  librarySaveInFlight = true;
  try {
    while (pendingLibraryPayload !== null) {
      const payload = pendingLibraryPayload;
      pendingLibraryPayload = null;
      const userDir = app.getPath('userData');
      await fsp.mkdir(userDir, { recursive: true });
      const libraryPath = path.join(userDir, 'library.json');
      const tmpPath = `${libraryPath}.tmp`;
      await fsp.writeFile(tmpPath, JSON.stringify(payload), 'utf-8');
      await fsp.rename(tmpPath, libraryPath);
    }
  } finally {
    librarySaveInFlight = false;
  }
}

ipcMain.handle('load-library-data', async () => {
  try {
    const libraryPath = path.join(app.getPath('userData'), 'library.json');
    const raw = await fsp.readFile(libraryPath, 'utf-8');
    const data = JSON.parse(raw);
    return { success: true, exists: true, data };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { success: true, exists: false, data: null };
    }
    console.error('load-library-data error:', err.message);
    return { success: false, exists: false, error: err.message };
  }
});

ipcMain.handle('save-library-data', async (event, data) => {
  try {
    pendingLibraryPayload = data;
    await flushLibrarySaveQueue();
    return { success: true };
  } catch (err) {
    console.error('save-library-data error:', err.message);
    return { success: false, error: err.message };
  }
});

// Fetch raw audio buffer directly without browser CORS restrictions (zero-copy binary Uint8Array)
ipcMain.handle('fetch-audio', async (event, url) => {
  try {
    if (!url || typeof url !== 'string') {
      return { success: false, error: 'URL audio invalide' };
    }
    if (url.startsWith('blob:')) {
      return { success: false, error: 'URL temporaire blob expirée' };
    }
    if (url.startsWith('data:')) {
      const base64Data = url.split(',')[1];
      const buf = Buffer.from(base64Data, 'base64');
      return { success: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
    }
    if (url.startsWith('file://')) {
      let localPath = '';
      try {
        localPath = fileURLToPath(url);
      } catch {
        localPath = decodeURIComponent(url.replace(/^file:\/\/\/?/, ''));
      }
      if (localPath) {
        try {
          const buf = await fsp.readFile(localPath);
          return { success: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
        } catch (readErr) {
          if (readErr.code !== 'ENOENT') throw readErr;
        }
      }
      return { success: false, error: `Fichier introuvable: ${localPath}` };
    }
    if (!/^https?:\/\//i.test(url)) {
      try {
        const buf = await fsp.readFile(url);
        return { success: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
      } catch (readErr) {
        if (readErr.code !== 'ENOENT') throw readErr;
      }
    }
    const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!resp.ok) throw new Error(`HTTP error ${resp.status}`);
    const ab = await resp.arrayBuffer();
    return { success: true, data: new Uint8Array(ab) };
  } catch (err) {
    console.error('fetch-audio error:', err.message);
    return { success: false, error: err.message };
  }
});

// Download and cache any MyInstants or remote sound to local disk for offline playback
ipcMain.handle('download-sound', async (event, { url, title }) => {
  try {
    let realUrl = url;
    let resolvedTitle = title;

    // Handle MyInstants page URLs (e.g. https://www.myinstants.com/en/instant/bruh/)
    if (url.includes('myinstants.com') && !url.includes('/media/sounds/')) {
      const pageResp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const html = await pageResp.text();

      const audioMatch = html.match(/var preloadAudioUrl = '([^']+)';/) ||
                         html.match(/play\('([^']+\.mp3)'\)/) ||
                         html.match(/src="([^"]+\.mp3)"/);
      if (audioMatch) {
        realUrl = audioMatch[1].startsWith('http')
          ? audioMatch[1]
          : `https://www.myinstants.com${audioMatch[1]}`;
      }

      if (html.includes('<title>')) {
        const rawTitle = html.split('<title>')[1].split('</title>')[0];
        resolvedTitle = rawTitle.split('-')[0].replace('Instant Sound Effect Button', '').trim();
      }
    }

    const resp = await fetch(realUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!resp.ok) throw new Error(`HTTP error ${resp.status}`);
    const arrayBuffer = await resp.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Save permanently in AppData/FreePad/sounds
    const soundsDir = path.join(app.getPath('userData'), 'sounds');
    if (!fs.existsSync(soundsDir)) fs.mkdirSync(soundsDir, { recursive: true });

    const safeName = (resolvedTitle || 'sound')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .slice(0, 30);
    const fileName = `${safeName}_${Date.now()}.mp3`;
    const filePath = path.join(soundsDir, fileName);
    fs.writeFileSync(filePath, buffer);

    const base64 = buffer.toString('base64');
    const dataUrl = `data:audio/mpeg;base64,${base64}`;

    return {
      success: true,
      filePath,
      dataUrl,
      title: resolvedTitle,
      realUrl
    };
  } catch (err) {
    console.error('download-sound error:', err.message);
    return { success: false, error: err.message };
  }
});

// ==========================================
// 1. FREEPAD NATIVE APO DRIVER BRIDGE (100% INDEPENDENT - ZERO SOUNDPAD)
// ==========================================
let apoBridgeProcess = null;
let setupBinariesPromise = null;

function isPipeAlive(timeoutMs = 180) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const sock = net.connect('\\\\.\\pipe\\freepad_apo', () => {
      sock.end();
      done(true);
    });
    sock.on('error', () => done(false));
    setTimeout(() => {
      try { sock.destroy(); } catch (e) {}
      done(false);
    }, timeoutMs);
  });
}

function killApoBridgeAsync() {
  return new Promise((resolve) => {
    exec('taskkill /F /IM FreePadApoBridge.exe', { windowsHide: true }, () => resolve());
  });
}

async function setupBinaries(force = false) {
  if (setupBinariesPromise && !force) return setupBinariesPromise;
  setupBinariesPromise = (async () => {
    try {
      const binDir = path.join(app.getPath('userData'), 'bin');
      await fsp.mkdir(binDir, { recursive: true });

      const stampPath = path.join(binDir, '.freepad_version');
      const currentVersion = app.getVersion();
      let installedVersion = '';
      try {
        installedVersion = (await fsp.readFile(stampPath, 'utf-8')).trim();
      } catch {}
      const versionChanged = installedVersion !== currentVersion;

      const filesToCopy = [
        { name: 'FreePadApoBridge.exe', subpath: 'driver/FreePadApoBridge.exe' },
        { name: 'UniteFx.dll', subpath: 'driver/UniteFx.dll' },
        { name: 'install_apo.ps1', subpath: 'installer/install_apo.ps1' },
        { name: 'yt-dlp.exe', subpath: 'driver/yt-dlp.exe' }
      ];

      for (const item of filesToCopy) {
        const dest = path.join(binDir, item.name);
        const possibleSources = [
          path.join(process.resourcesPath, item.subpath),
          path.join(process.resourcesPath, 'app.asar.unpacked', item.subpath),
          path.join(__dirname, '..', item.subpath),
          path.join(path.dirname(app.getPath('exe')), item.subpath),
          path.join(process.cwd(), item.subpath)
        ];

        for (const src of possibleSources) {
          let srcStat = null;
          try {
            srcStat = await fsp.stat(src);
          } catch {
            continue;
          }
          try {
            let destStat = null;
            try {
              destStat = await fsp.stat(dest);
            } catch {}

            // Skip reading 18MB yt-dlp.exe and skip taskkill when unchanged!
            const needsCopy = !destStat || destStat.size !== srcStat.size || versionChanged || force;
            if (needsCopy) {
              if (item.name === 'FreePadApoBridge.exe') {
                const alive = await isPipeAlive(150);
                if (alive) await killApoBridgeAsync();
              }
              await fsp.copyFile(src, dest);
            }
            break;
          } catch (copyErr) {
            console.warn(`Could not copy ${item.name}:`, copyErr.message);
          }
        }
      }

      // Copy vbcable directory if present & missing
      const vbcableDest = path.join(binDir, 'vbcable');
      let vbcableExists = false;
      try {
        await fsp.access(path.join(vbcableDest, 'VBCABLE_Setup_x64.exe'));
        vbcableExists = true;
      } catch {}
      if (!vbcableExists) {
        const vbcableSources = [
          path.join(process.resourcesPath, 'driver', 'vbcable'),
          path.join(process.resourcesPath, 'app.asar.unpacked', 'driver', 'vbcable'),
          path.join(__dirname, '..', 'driver', 'vbcable'),
          path.join(path.dirname(app.getPath('exe')), 'driver', 'vbcable'),
          path.join(process.cwd(), 'driver', 'vbcable')
        ];
        for (const srcDir of vbcableSources) {
          try {
            await fsp.access(srcDir);
            await fsp.cp(srcDir, vbcableDest, { recursive: true });
            break;
          } catch {}
        }
      }

      if (versionChanged) {
        await fsp.writeFile(stampPath, currentVersion, 'utf-8').catch(() => {});
      }

      return path.join(binDir, 'FreePadApoBridge.exe');
    } catch (err) {
      console.error("setupBinaries error:", err.message);
      return path.join(app.getPath('userData'), 'bin', 'FreePadApoBridge.exe');
    }
  })();
  return setupBinariesPromise;
}

function getYtDlpPath() {
  const binDir = path.join(app.getPath('userData'), 'bin');
  const candidates = [
    path.join(binDir, 'yt-dlp.exe'),
    path.join(process.resourcesPath, 'driver', 'yt-dlp.exe'),
    path.join(process.resourcesPath, 'app.asar.unpacked', 'driver', 'yt-dlp.exe'),
    path.join(__dirname, '..', 'driver', 'yt-dlp.exe'),
    path.join(path.dirname(app.getPath('exe')), 'driver', 'yt-dlp.exe'),
    path.join(process.cwd(), 'driver', 'yt-dlp.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'yt-dlp';
}

function getFfmpegPath() {
  const candidates = [
    path.join(app.getPath('userData'), 'bin', 'ffmpeg.exe'),
    path.join(process.resourcesPath, 'driver', 'ffmpeg.exe'),
    path.join(process.resourcesPath, 'app.asar.unpacked', 'driver', 'ffmpeg.exe'),
    path.join(__dirname, '..', 'driver', 'ffmpeg.exe'),
    path.join(path.dirname(app.getPath('exe')), 'driver', 'ffmpeg.exe'),
    path.join(process.cwd(), 'driver', 'ffmpeg.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

let _ensureBridgePromise = null;

function ensureApoBridgeRunning() {
  if (_ensureBridgePromise) return _ensureBridgePromise;
  _ensureBridgePromise = new Promise((resolve) => {
    const probe = net.connect('\\\\.\\pipe\\freepad_apo', () => {
      probe.end();
      resolve(true);
    });

    probe.on('error', async () => {
      try {
        const bridgeExe = await setupBinaries();
        if (fs.existsSync(bridgeExe)) {
          apoBridgeProcess = spawn(bridgeExe, [], {
            detached: true,
            windowsHide: true,
            stdio: 'ignore'
          });
          apoBridgeProcess.on('error', (err) => {
            console.warn("apoBridgeProcess spawn error:", err.message);
          });
          apoBridgeProcess.unref();
        }
      } catch (e) {
        console.warn("Could not spawn FreePadApoBridge:", e.message);
      }
      setTimeout(() => resolve(true), 250);
    });
  }).finally(() => {
    _ensureBridgePromise = null;
  });
  return _ensureBridgePromise;
}

function sendApoCommand(cmd, payload = null) {
  return new Promise(async (resolve) => {
    try {
      await ensureApoBridgeRunning();
      let attempts = 0;
      const maxAttempts = 4;

      function tryConnect() {
        attempts++;
        const client = net.connect('\\\\.\\pipe\\freepad_apo', () => {
          let buffer = '';
          const onData = (chunk) => {
            buffer += chunk.toString('utf8');
            if (buffer.includes('\n')) {
              client.off('data', onData);
              client.end();
              resolve({ success: true, response: buffer.trim() });
            }
          };
          client.on('data', onData);

          client.write(cmd + '\n');
          if (payload) {
            client.write(payload);
          }
        });

        client.on('error', (err) => {
          if (attempts < maxAttempts) {
            setTimeout(tryConnect, 100);
          } else {
            resolve({ success: false, error: err.message });
          }
        });

        const timeoutMs = payload ? Math.max(30000, Math.ceil((payload.length / 192000) * 1000) + 15000) : 15000;
        setTimeout(() => {
          try { client.destroy(); } catch (e) {}
        }, timeoutMs);
      }

      tryConnect();
    } catch (err) {
      resolve({ success: false, error: err.message });
    }
  });
}

ipcMain.handle('check-apo-status', async () => {
  try {
    const dllInstalled = fs.existsSync('C:\\Windows\\System32\\UniteFx1.8.0.dll');
    const res = await sendApoCommand('STATUS');
    let isActive = false;
    let details = null;
    if (res.success && res.response) {
      try {
        const clean = res.response.replace(/^\uFEFF/, '').trim();
        const json = JSON.parse(clean);
        isActive = !!json.active;
        details = json;
      } catch (e) {
        console.warn("check-apo-status JSON parse failed:", e.message, "raw:", res.response);
      }
    }
    return { 
      isAvailable: dllInstalled || isActive, 
      isActive,
      details 
    };
  } catch (err) {
    const dllInstalled = fs.existsSync('C:\\Windows\\System32\\UniteFx1.8.0.dll');
    return { isAvailable: dllInstalled, error: err.message };
  }
});

// Stream raw IEEE 754 32-bit Float 48,000 Hz PCM into physical microphone APO bridge
ipcMain.handle('play-apo-pcm', async (event, { pcmArray, sampleRate = 48000, channels = 1 }) => {
  if (isUpdateLocked()) {
    return { success: false, error: 'Mise à jour obligatoire requise' };
  }
  try {
    const pcmBuffer = toBuffer(pcmArray);
    const cmd = `PLAY_PCM ${pcmBuffer.length}`;
    const res = await sendApoCommand(cmd, pcmBuffer);
    return res;
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('stop-apo-pcm', async () => {
  return await sendApoCommand('STOP');
});

// Persistent low-latency streaming socket for real-time Voice Changer APO injection
let voiceStreamSocket = null;

ipcMain.handle('start-voice-stream', async (event, { blockVoice = true } = {}) => {
  if (isUpdateLocked()) {
    return { success: false, error: 'Mise à jour obligatoire requise' };
  }
  try {
    await ensureApoBridgeRunning();
    if (blockVoice) {
      await sendApoCommand('SET_BLOCK_VOICE 1');
    }
    if (voiceStreamSocket) {
      try { voiceStreamSocket.destroy(); } catch (e) {}
      voiceStreamSocket = null;
    }

    return new Promise((resolve) => {
      const socket = net.connect('\\\\.\\pipe\\freepad_apo', () => {
        socket.write('START_VOICE_STREAM\n');
      });

      socket.once('data', (data) => {
        const text = data.toString('utf8').trim();
        if (text.includes('STREAM_READY')) {
          voiceStreamSocket = socket;
          resolve({ success: true });
        } else {
          resolve({ success: false, error: text });
        }
      });

      socket.on('error', (err) => {
        console.warn('voiceStreamSocket error:', err.message);
        voiceStreamSocket = null;
        resolve({ success: false, error: err.message });
      });

      socket.on('close', () => {
        voiceStreamSocket = null;
      });
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('send-voice-stream-chunk', async (event, { pcmArray }) => {
  if (!voiceStreamSocket || voiceStreamSocket.destroyed) {
    return { success: false, error: 'Stream socket not active' };
  }
  try {
    const buffer = toBuffer(pcmArray);
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeInt32LE(buffer.length, 0);
    voiceStreamSocket.write(lenBuf);
    voiceStreamSocket.write(buffer);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// High-speed one-way event for real-time live voice changer stream (zero Promise overhead)
ipcMain.on('send-voice-stream-chunk-fast', (event, pcmArray) => {
  if (!voiceStreamSocket || voiceStreamSocket.destroyed || isUpdateLocked()) return;
  try {
    const buffer = toBuffer(pcmArray);
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeInt32LE(buffer.length, 0);
    voiceStreamSocket.write(lenBuf);
    voiceStreamSocket.write(buffer);
  } catch (e) {}
});

ipcMain.handle('stop-voice-stream', async () => {
  try {
    if (voiceStreamSocket) {
      try { voiceStreamSocket.end(); } catch (e) {}
      voiceStreamSocket = null;
    }
    await sendApoCommand('SET_BLOCK_VOICE 0');
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Run 1-click APO driver installer with administrator UAC elevation
ipcMain.handle('install-apo-driver', async () => {
  try {
    await setupBinaries();
    const binDir = path.join(app.getPath('userData'), 'bin');
    const ps1Path = path.join(binDir, 'install_apo.ps1');

    // Always ensure the latest install_apo.ps1 is copied to userData/bin
    const altSources = [
      path.join(process.resourcesPath, 'installer', 'install_apo.ps1'),
      path.join(process.resourcesPath, 'app.asar.unpacked', 'installer', 'install_apo.ps1'),
      path.join(__dirname, '..', 'installer', 'install_apo.ps1'),
      path.join(path.dirname(app.getPath('exe')), 'installer', 'install_apo.ps1'),
      path.join(process.cwd(), 'installer', 'install_apo.ps1')
    ];
    for (const src of altSources) {
      if (fs.existsSync(src)) {
        try {
          fs.copyFileSync(src, ps1Path);
          break;
        } catch (e) {
          console.warn('Could not copy updated install_apo.ps1:', e.message);
        }
      }
    }

    if (!fs.existsSync(ps1Path)) {
      return { success: false, error: "Fichier install_apo.ps1 introuvable" };
    }

    const winDir = process.env.WINDIR || 'C:\\Windows';
    const sysnativePs = path.join(winDir, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const sys32Ps = path.join(winDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const nativePs = fs.existsSync(sysnativePs) ? sysnativePs : (fs.existsSync(sys32Ps) ? sys32Ps : 'powershell.exe');

    // Create an installer batch script in userData/bin
    const batPath = path.join(binDir, 'run_install.bat');
    const batContent = `@echo off
chcp 65001 >nul
title FreePad — Installation du Pilote Micro Direct (APO) — Fait par zioti
cd /d "%~dp0"
cls
if exist "%WINDIR%\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe" (
    "%WINDIR%\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "${ps1Path}"
) else (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${ps1Path}"
)
`;
    fs.writeFileSync(batPath, batContent, 'utf8');

    // 100% Reliable Native Windows UAC Elevation directly via PowerShell Start-Process (Fait par zioti)
    // Avoids wscript/cscript dependency which can be blocked by security software
    const psCmd = `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File ""${ps1Path}""'`;
    exec(`"${nativePs}" -NoProfile -Command "${psCmd}"`, (err) => {
      if (err) {
        console.warn("Direct PowerShell elevation failed, trying batch fallback:", err.message);
        try {
          const vbsPath = path.join(binDir, 'elevate.vbs');
          const vbsContent = `Set objShell = CreateObject("Shell.Application")\r\nobjShell.ShellExecute "cmd.exe", "/c """"${batPath}""""", "", "runas", 1\r\n`;
          fs.writeFileSync(vbsPath, vbsContent, 'utf8');
          const wscript = spawn('wscript.exe', [vbsPath], { detached: true, windowsHide: false, stdio: 'ignore' });
          wscript.unref();
        } catch (e) {}
      }
    });

    return { success: true };
  } catch (err) {
    console.error('install-apo-driver error:', err.message);
    return { success: false, error: err.message };
  }
});

// Run 1-click Virtual Audio Cable driver installer with administrator UAC elevation
ipcMain.handle('install-virtual-cable', async () => {
  try {
    await setupBinaries();
    const binDir = path.join(app.getPath('userData'), 'bin');

    const possibleSetups = [
      path.join(binDir, 'vbcable', 'VBCABLE_Setup_x64.exe'),
      path.join(process.resourcesPath, 'driver', 'vbcable', 'VBCABLE_Setup_x64.exe'),
      path.join(process.resourcesPath, 'app.asar.unpacked', 'driver', 'vbcable', 'VBCABLE_Setup_x64.exe'),
      path.join(__dirname, '..', 'driver', 'vbcable', 'VBCABLE_Setup_x64.exe'),
      path.join(process.cwd(), 'driver', 'vbcable', 'VBCABLE_Setup_x64.exe')
    ];
    let setupPath = null;
    for (const p of possibleSetups) {
      if (fs.existsSync(p)) {
        setupPath = p;
        break;
      }
    }

    if (!setupPath) {
      return { success: false, error: "Installateur du câble audio virtuel introuvable" };
    }

    const setupDir = path.dirname(setupPath);
    const batPath = path.join(binDir, 'run_install_cable.bat');
    const batContent = `@echo off
chcp 65001 >nul
title FreePad — Installation du Câble Audio Virtuel
cd /d "${setupDir}"
"${setupPath}" -i -h
net stop audiosrv >nul 2>&1
net start audiosrv >nul 2>&1
`;
    fs.writeFileSync(batPath, batContent, 'utf8');

    const vbsPath = path.join(binDir, 'elevate_cable.vbs');
    const vbsContent = `Set objShell = CreateObject("Shell.Application")
objShell.ShellExecute "cmd.exe", "/c """"${batPath}""""", "", "runas", 1
`;
    fs.writeFileSync(vbsPath, vbsContent, 'utf8');

    const wscript = spawn('wscript.exe', [vbsPath], {
      detached: true,
      windowsHide: false,
      stdio: 'ignore'
    });
    wscript.unref();

    return { success: true };
  } catch (err) {
    console.error('install-virtual-cable error:', err.message);
    return { success: false, error: err.message };
  }
});

// ==========================================
// 2. MULTILINGUAL & ACCENTS TTS (NEURAL & GOOGLE) + TRANSLATE + ELEVENLABS (Fait par zioti)
// ==========================================
// msedge-tts is lazy-loaded via getMsEdgeModule() on first neural TTS request (saves ~409ms startup!)

ipcMain.handle('generate-tts', async (event, { text, voice = 'fr-FR-HenriNeural', lang = 'fr', engine = 'neural' }) => {
  try {
    if (!text || !text.trim()) throw new Error("Texte vide");
    const rawText = text.trim();

    const ttsDir = path.join(app.getPath('userData'), 'sounds', 'tts');
    if (!fs.existsSync(ttsDir)) fs.mkdirSync(ttsDir, { recursive: true });

    // 1. MOTEUR NEURAL MICROSOFT (Studio Réaliste HD - 100% Gratuit, Défaut)
    const { MsEdgeTTS, OUTPUT_FORMAT } = engine === 'neural' ? getMsEdgeModule() : {};
    if (engine === 'neural' && MsEdgeTTS) {
      try {
        const tts = new MsEdgeTTS();
        await tts.setMetadata(voice || 'fr-FR-HenriNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const tempDir = path.join(ttsDir, 'temp_' + Date.now());
        if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

        const res = await tts.toFile(tempDir, rawText);
        tts.close();

        const buffer = fs.readFileSync(res.audioFilePath);
        fs.rmSync(tempDir, { recursive: true, force: true });

        const safeSnippet = rawText.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 20);
        const fileName = `neural_${voice}_${Date.now()}.mp3`;
        const filePath = path.join(ttsDir, fileName);
        fs.writeFileSync(filePath, buffer);

        const base64 = buffer.toString('base64');
        return {
          success: true,
          text: rawText,
          engine: 'neural',
          voice,
          filePath,
          dataUrl: `data:audio/mpeg;base64,${base64}`,
          title: `🎙️ "${rawText.slice(0, 35)}"`
        };
      } catch (neuralErr) {
        console.warn("[TTS] Edge Neural synthesis failed, falling back to Google:", neuralErr.message);
        // Fallback to Google below
      }
    }

    // 2. MOTEUR GOOGLE TRANSLATE (Optionnel ou Fallback)
    const chunks = [];
    if (rawText.length <= 180) {
      chunks.push(rawText);
    } else {
      const sentences = rawText.match(/[^.!?\n,;]+[.!?\n,;]*|\S+/g) || [rawText];
      let current = '';
      for (const s of sentences) {
        if ((current + ' ' + s).trim().length <= 180) {
          current = (current + ' ' + s).trim();
        } else {
          if (current) chunks.push(current);
          if (s.length > 180) {
            for (let i = 0; i < s.length; i += 180) {
              chunks.push(s.slice(i, i + 180));
            }
            current = '';
          } else {
            current = s;
          }
        }
      }
      if (current) chunks.push(current);
    }

    const buffers = [];
    for (const chunk of chunks) {
      if (!chunk.trim()) continue;
      const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk.trim())}&tl=${lang}&client=tw-ob`;
      const resp = await fetch(ttsUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      if (!resp.ok) throw new Error(`Google TTS error: ${resp.status}`);
      const arrayBuffer = await resp.arrayBuffer();
      buffers.push(Buffer.from(arrayBuffer));
    }

    if (buffers.length === 0) throw new Error("Aucun audio généré");
    const buffer = Buffer.concat(buffers);

    const safeSnippet = rawText.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 20);
    const fileName = `google_${safeSnippet}_${Date.now()}.mp3`;
    const filePath = path.join(ttsDir, fileName);
    fs.writeFileSync(filePath, buffer);

    const base64 = buffer.toString('base64');
    return {
      success: true,
      text: rawText,
      engine: 'google',
      lang,
      filePath,
      dataUrl: `data:audio/mpeg;base64,${base64}`,
      title: `🗣️ "${rawText.slice(0, 35)}"`
    };
  } catch (err) {
    console.error("TTS generation error:", err.message);
    return { success: false, error: err.message };
  }
});

// Translation API (Fast, Free, No API key required - Fait par zioti)
ipcMain.handle('translate-text', async (event, { text, targetLang = 'en', sourceLang = 'auto' }) => {
  try {
    if (!text || !text.trim()) return { success: false, error: 'Texte vide' };
    const cleanText = text.trim();
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sourceLang}&tl=${targetLang}&dt=t&q=${encodeURIComponent(cleanText)}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    if (!resp.ok) throw new Error(`Erreur traduction HTTP ${resp.status}`);
    const json = await resp.json();
    const translatedText = json[0].map(s => s[0]).join('');
    return { success: true, originalText: cleanText, translatedText, targetLang };
  } catch (err) {
    console.error("Translation error:", err.message);
    return { success: false, error: err.message };
  }
});

// ElevenLabs Voices API (Fait par zioti)
ipcMain.handle('elevenlabs-get-voices', async (event, { apiKey }) => {
  try {
    if (!apiKey || !apiKey.trim()) throw new Error("Clé API ElevenLabs manquante");
    const resp = await fetch('https://api.elevenlabs.io/v1/voices', {
      headers: {
        'xi-api-key': apiKey.trim()
      }
    });
    if (!resp.ok) {
      const errJson = await resp.json().catch(() => ({}));
      throw new Error(errJson.detail?.message || `Erreur ElevenLabs HTTP ${resp.status}`);
    }
    const data = await resp.json();
    return { success: true, voices: data.voices || [] };
  } catch (err) {
    console.error("ElevenLabs get voices error:", err.message);
    return { success: false, error: err.message };
  }
});

// ElevenLabs TTS Synthesis API (Fait par zioti)
ipcMain.handle('elevenlabs-generate-tts', async (event, { apiKey, voiceId, text, modelId = 'eleven_multilingual_v2', stability = 0.5, similarityBoost = 0.75 }) => {
  try {
    if (!apiKey || !apiKey.trim()) throw new Error("Clé API ElevenLabs requise");
    if (!voiceId) throw new Error("ID de voix requis");
    if (!text || !text.trim()) throw new Error("Texte vide");

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey.trim(),
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg'
      },
      body: JSON.stringify({
        text: text.trim(),
        model_id: modelId,
        voice_settings: {
          stability: Number(stability) || 0.5,
          similarity_boost: Number(similarityBoost) || 0.75
        }
      })
    });

    if (!resp.ok) {
      const errJson = await resp.json().catch(() => ({}));
      throw new Error(errJson.detail?.message || `Erreur ElevenLabs HTTP ${resp.status}`);
    }

    const arrayBuffer = await resp.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const ttsDir = path.join(app.getPath('userData'), 'sounds', 'tts');
    if (!fs.existsSync(ttsDir)) fs.mkdirSync(ttsDir, { recursive: true });

    const safeSnippet = text.trim().toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 20);
    const fileName = `11labs_${safeSnippet}_${Date.now()}.mp3`;
    const filePath = path.join(ttsDir, fileName);
    fs.writeFileSync(filePath, buffer);

    const base64 = buffer.toString('base64');
    const dataUrl = `data:audio/mpeg;base64,${base64}`;

    return {
      success: true,
      text: text.trim(),
      filePath,
      dataUrl,
      title: `💎 "${text.trim().slice(0, 30)}"`
    };
  } catch (err) {
    console.error("ElevenLabs TTS error:", err.message);
    return { success: false, error: err.message };
  }
});

// ==========================================
// 3B. IA EN APPEL (BYOK Multi-LLM, STT, Persistent Edge TTS & Native Loopback)
// ==========================================
const aiCallControllers = new Map();
let _warmEdgeTts = null;
let _warmEdgeVoice = '';
let _warmEdgeInitPromise = null;
let _loopbackStreamSocket = null;
let _loopbackStreamToken = 0;

function closeWarmEdgeTts() {
  if (_warmEdgeTts) {
    try { _warmEdgeTts.close(); } catch {}
    _warmEdgeTts = null;
    _warmEdgeVoice = '';
    _warmEdgeInitPromise = null;
  }
}

async function getWarmEdgeTts(voice) {
  const targetVoice = voice || 'fr-FR-RemyMultilingualNeural';
  const { MsEdgeTTS, OUTPUT_FORMAT } = getMsEdgeModule();
  if (!MsEdgeTTS) return null;

  if (_warmEdgeTts && _warmEdgeVoice === targetVoice) {
    if (_warmEdgeInitPromise) {
      await _warmEdgeInitPromise;
    }
    return _warmEdgeTts;
  }

  closeWarmEdgeTts();
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 5000, synthesisTimeoutMs: 4500 });
  _warmEdgeTts = tts;
  _warmEdgeVoice = targetVoice;
  const initPromise = tts.setMetadata(targetVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  _warmEdgeInitPromise = initPromise;
  try {
    await initPromise;
    if (_warmEdgeInitPromise === initPromise) _warmEdgeInitPromise = null;
    return tts;
  } catch (err) {
    if (_warmEdgeTts === tts) closeWarmEdgeTts();
    throw err;
  }
}

async function synthesizeEdgeStreamToBuffer(tts, text, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    let audioStream = null;

    const done = (err, buf) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(buf);
    };

    const onAbort = () => {
      try { if (audioStream) audioStream.destroy(new Error('Synthèse annulée')); } catch {}
      done(new Error('Synthèse annulée'));
    };

    if (signal?.aborted) {
      done(new Error('Synthèse annulée'));
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const res = tts.toStream(text);
      audioStream = res?.audioStream;
      if (!audioStream) {
        done(new Error('Flux audio Edge TTS indisponible'));
        return;
      }
      audioStream.on('data', (chunk) => {
        if (chunk && chunk.length > 0) chunks.push(chunk);
      });
      audioStream.on('error', (err) => done(err));
      audioStream.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (buf.length === 0) done(new Error('Audio Edge TTS vide'));
        else done(null, buf);
      });
    } catch (err) {
      done(err);
    }
  });
}

function stopNativeLoopbackStream() {
  _loopbackStreamToken++;
  if (_loopbackStreamSocket) {
    try { _loopbackStreamSocket.destroy(); } catch {}
    _loopbackStreamSocket = null;
  }
}

ipcMain.handle('ai-call-start-loopback', async () => {
  stopNativeLoopbackStream();
  const token = _loopbackStreamToken;
  try {
    await ensureApoBridgeRunning();
    return await new Promise((resolve) => {
      let resolved = false;
      let headerParsed = false;
      let headerBuf = '';
      let carry = null;
      let sourceCount = 0;

      const finish = (result) => {
        if (resolved) return;
        resolved = true;
        resolve(result);
      };

      const socket = net.connect('\\\\.\\pipe\\freepad_apo');
      _loopbackStreamSocket = socket;

      const startTimer = setTimeout(() => {
        if (!headerParsed) {
          try { socket.destroy(); } catch {}
          finish({ success: false, error: 'Délai dépassé sur le pont WASAPI loopback' });
        }
      }, 3500);

      socket.on('connect', () => {
        if (token !== _loopbackStreamToken) {
          try { socket.destroy(); } catch {}
          finish({ success: false, aborted: true });
          return;
        }
        socket.write('STREAM_LOOPBACK\n');
      });

      socket.on('data', (data) => {
        if (token !== _loopbackStreamToken) {
          try { socket.destroy(); } catch {}
          return;
        }

        let pcmBuf = data;
        if (!headerParsed) {
          const nlIdx = data.indexOf(0x0A); // '\n'
          if (nlIdx === -1) {
            headerBuf += data.toString('utf8');
            if (headerBuf.length > 512) {
              clearTimeout(startTimer);
              try { socket.destroy(); } catch {}
              finish({ success: false, error: 'En-tête loopback invalide' });
            }
            return;
          }
          headerBuf += data.subarray(0, nlIdx).toString('utf8');
          const headerLine = headerBuf.replace(/^\uFEFF/, '').trim();
          headerParsed = true;
          clearTimeout(startTimer);

          if (!headerLine.startsWith('LOOPBACK_READY')) {
            try { socket.destroy(); } catch {}
            finish({ success: false, error: headerLine || 'Loopback refusé (mets à jour FreePad)' });
            return;
          }
          const parts = headerLine.split(/\s+/);
          sourceCount = parseInt(parts[1], 10) || 1;
          const sampleRate = parseInt(parts[2], 10) || 16000;
          finish({ success: true, sourceCount, sampleRate });

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('ai-call-loopback-status', { active: true, sourceCount, sampleRate });
          }

          pcmBuf = data.subarray(nlIdx + 1);
          if (!pcmBuf || pcmBuf.length === 0) return;
        }

        // Guarantee even byte count for Int16 samples
        let chunk = pcmBuf;
        if (carry) {
          chunk = Buffer.concat([carry, pcmBuf]);
          carry = null;
        }
        if ((chunk.length & 1) === 1) {
          carry = chunk.subarray(chunk.length - 1);
          chunk = chunk.subarray(0, chunk.length - 1);
        }
        if (chunk.length === 0) return;

        if (mainWindow && !mainWindow.isDestroyed()) {
          const view = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
          mainWindow.webContents.send('ai-call-loopback-chunk', view);
        }
      });

      socket.on('error', (err) => {
        clearTimeout(startTimer);
        if (_loopbackStreamSocket === socket) _loopbackStreamSocket = null;
        if (!headerParsed) {
          finish({ success: false, error: err?.message || 'Erreur pipe loopback' });
        } else if (token === _loopbackStreamToken && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('ai-call-loopback-status', { active: false, error: err?.message });
        }
      });

      socket.on('close', () => {
        clearTimeout(startTimer);
        if (_loopbackStreamSocket === socket) _loopbackStreamSocket = null;
        if (!headerParsed) {
          finish({ success: false, error: 'Pont loopback fermé (redémarre FreePad si besoin)' });
        } else if (token === _loopbackStreamToken && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('ai-call-loopback-status', { active: false });
        }
      });
    });
  } catch (err) {
    return { success: false, error: err?.message || 'Erreur démarrage loopback' };
  }
});

ipcMain.handle('ai-call-stop-loopback', async () => {
  stopNativeLoopbackStream();
  return { success: true };
});

ipcMain.handle('ai-call-warmup-tts', async (event, { voice = 'fr-FR-RemyMultilingualNeural' } = {}) => {
  try {
    await getWarmEdgeTts(voice);
    return { success: true };
  } catch (err) {
    return { success: false, error: err?.message || 'Pré-connexion TTS échouée' };
  }
});

const OPENAI_COMPAT_ENDPOINTS = {
  openai: 'https://api.openai.com/v1/chat/completions',
  grok: 'https://api.x.ai/v1/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions'
};

const WHISPER_SILENCE_PATTERNS = [
  /^[\s.,!?…\-–—()\[\]"'«»]*$/,
  /sous[- ]?titres?\s+(r[ée]alis[ée]s?|faits?|par|de)/i,
  /amara\.org/i,
  /merci\s+d['’]avoir\s+regard[ée]/i,
  /abonne[zr]?[- ]?vous/i,
  /all rights reserved/i,
  /^thanks?\s+for\s+watching[.!]*$/i,
  /^\s*(you|bye|mbc|www\..*)\s*[.!]*$/i,
  /^(euh+|hm+|hmm+|ah+|oh+)\s*[.!?…]*$/i
];

function isLikelySilenceHallucination(text) {
  const clean = String(text || '').trim();
  if (clean.length < 2) return true;
  return WHISPER_SILENCE_PATTERNS.some((re) => re.test(clean));
}

function sanitizeSpokenReply(text) {
  if (!text) return '';
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*[^*\n]{1,40}\*/g, ' ')
    .replace(/[_~`#>*]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    // Fix glued sentences like "ensemble.On" -> "ensemble. On"
    .replace(/([.!?…])([A-ZÀ-ÖØ-Þ])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

function enforceConciseSpokenReply(text, maxTokens = 45) {
  const clean = sanitizeSpokenReply(text);
  if (!clean) return '';

  // Split into sentences and deduplicate repeated loops (common on low-effort reasoning models)
  const rawSentences = clean.match(/[^.!?…]+[.!?…]*/g) || [clean];
  const unique = [];
  const seen = new Set();
  for (const s of rawSentences) {
    const t = s.trim();
    if (!t) continue;
    const norm = t.toLowerCase().replace(/[^a-z0-9à-ÿ]+/g, ' ').trim();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    unique.push(t);
  }
  if (unique.length === 0) return clean;

  const budgetTok = Math.max(20, Number(maxTokens) || 45);
  const maxWords = budgetTok <= 45 ? 12 : budgetTok <= 70 ? 18 : Math.round(budgetTok * 0.45);
  const maxSentences = budgetTok <= 70 ? 1 : 3;

  const kept = [];
  let wordCount = 0;
  for (const s of unique) {
    const words = s.split(/\s+/).filter(Boolean);
    if (kept.length === 0) {
      if (words.length > maxWords) {
        // Hard-cap runaway single sentence neatly
        let trimmed = words.slice(0, maxWords).join(' ').replace(/[,;:\s]+$/, '');
        if (!/[.!?…]$/.test(trimmed)) trimmed += '.';
        kept.push(trimmed);
        wordCount = maxWords;
        break;
      }
      kept.push(s);
      wordCount += words.length;
      // Allow a 2nd tiny sentence ONLY if first is very short (e.g. "Ah ok.") and total fits comfortably
      if (kept.length >= maxSentences && words.length >= 4) break;
    } else if (kept.length < maxSentences + 1 && wordCount + words.length <= maxWords) {
      kept.push(s);
      wordCount += words.length;
      if (kept.length >= maxSentences) break;
    } else {
      break;
    }
  }

  return kept.join(' ').trim();
}

function isReasoningModelId(modelId) {
  return /gpt-oss|(^|\/)(o1|o3|o4|gpt-5)|qwen3|deepseek-r1/i.test(String(modelId || ''));
}

function parseGeminiDirectJson(rawText) {
  const cleaned = String(rawText || '').trim();
  const unfenced = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const tryParse = (candidate) => {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === 'object') return obj;
    } catch {}
    return null;
  };

  let parsed = tryParse(unfenced);
  if (!parsed) {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start !== -1 && end > start) {
      parsed = tryParse(unfenced.slice(start, end + 1));
    }
  }
  if (parsed) {
    if (parsed.skip === true || parsed.s === true) {
      return { skip: true, heard: '', reply: '' };
    }
    const heard = String(parsed.heard ?? parsed.u ?? '').trim();
    const reply = String(parsed.reply ?? parsed.r ?? '').trim();
    if (!reply) return { skip: true, heard, reply: '' };
    return { skip: false, heard, reply };
  }
  return { skip: false, heard: '', reply: unfenced };
}

function createAbortHandle(requestId, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(new Error('Délai dépassé')); } catch {}
  }, timeoutMs);
  if (requestId) aiCallControllers.set(requestId, controller);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (requestId && aiCallControllers.get(requestId) === controller) {
        aiCallControllers.delete(requestId);
      }
    }
  };
}

function extractApiErrorMessage(errData, rawText, status) {
  if (errData) {
    if (typeof errData.error === 'string') return errData.error;
    if (errData.error?.message) return errData.error.message;
    if (errData.detail?.message) return errData.detail.message;
    if (typeof errData.detail === 'string') return errData.detail;
    if (errData.message) return errData.message;
  }
  const snippet = String(rawText || '').trim().slice(0, 180);
  return snippet || `HTTP ${status}`;
}

async function callGeminiChat({ apiKey, model, systemPrompt, messages, maxTokens, temperature, audioWavBytes, wakeMode, wakeWords, signal }) {
  const cleanModel = (model || 'gemini-2.5-flash').replace(/^models\//, '').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = [];
  for (const msg of (messages || [])) {
    if (!msg?.content) continue;
    contents.push({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(msg.content) }]
    });
  }

  let effectiveSystem = systemPrompt || '';
  if (audioWavBytes && audioWavBytes.length > 0) {
    const base64Audio = audioWavBytes.toString('base64');
    const audioPromptParts = [];
    if (wakeMode === 'wakeword' && Array.isArray(wakeWords) && wakeWords.length > 0) {
      audioPromptParts.push(
        `Écoute cet extrait audio d'un appel. Réponds UNIQUEMENT si l'un de ces mots-clés est prononcé: ${wakeWords.join(', ')}. ` +
        `Sinon renvoie {"skip":true}. `
      );
    } else {
      audioPromptParts.push(
        `Écoute cet extrait audio d'un appel vocal Discord. Si c'est du silence total ou du bruit sans aucune parole humaine, renvoie {"skip":true}. ` +
        `Sinon, même si la phrase est très courte ou familière, réponds naturellement. `
      );
    }
    audioPromptParts.push(
      `Sinon renvoie strictement un JSON compact: {"u":"ce qui a été dit (court)","r":"ta réponse orale courte"}.`
    );
    effectiveSystem = `${effectiveSystem}\n${audioPromptParts.join('')}`.trim();
    contents.push({
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'audio/wav', data: base64Audio } },
        { text: 'Réponds en JSON.' }
      ]
    });
  }

  const baseBody = {
    contents,
    generationConfig: {
      temperature: Number.isFinite(temperature) ? temperature : 0.7,
      maxOutputTokens: audioWavBytes && audioWavBytes.length > 0 ? Math.max(120, (maxTokens || 70) + 60) : (maxTokens || 70)
    }
  };
  if (effectiveSystem) {
    baseBody.systemInstruction = { parts: [{ text: effectiveSystem }] };
  }
  if (audioWavBytes && audioWavBytes.length > 0) {
    baseBody.generationConfig.responseMimeType = 'application/json';
  }

  const execute = async (withZeroThinking) => {
    const genCfg = { ...baseBody.generationConfig };
    if (withZeroThinking && /gemini-2\.5/i.test(cleanModel)) {
      genCfg.thinkingConfig = { thinkingBudget: 0 };
    }
    const body = { ...baseBody, generationConfig: genCfg };
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    });
  };

  let resp = await execute(true);
  if (!resp.ok && resp.status === 400) {
    const errText = await resp.text().catch(() => '');
    if (/thinking/i.test(errText)) {
      resp = await execute(false);
    } else {
      let errJson = null;
      try { errJson = JSON.parse(errText); } catch {}
      throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
    }
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    let errJson = null;
    try { errJson = JSON.parse(errText); } catch {}
    throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
  }

  const data = await resp.json();
  const candidate = data?.candidates?.[0];
  const rawParts = candidate?.content?.parts || [];
  const rawText = rawParts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();

  const usage = {
    inputTokens: data?.usageMetadata?.promptTokenCount || 0,
    outputTokens: (data?.usageMetadata?.candidatesTokenCount || 0) + (data?.usageMetadata?.thoughtsTokenCount || 0)
  };

  if (audioWavBytes && audioWavBytes.length > 0) {
    const parsed = parseGeminiDirectJson(rawText);
    return {
      skip: parsed.skip,
      heard: parsed.heard,
      reply: parsed.skip ? '' : enforceConciseSpokenReply(parsed.reply, maxTokens),
      usage
    };
  }

  const reply = enforceConciseSpokenReply(rawText, maxTokens);
  if (!reply) {
    const finishReason = candidate?.finishReason || 'UNKNOWN';
    throw new Error(`Réponse Gemini vide (finishReason=${finishReason})`);
  }

  return {
    skip: false,
    heard: '',
    reply,
    usage
  };
}

async function callClaudeChat({ apiKey, model, systemPrompt, messages, maxTokens, temperature, signal }) {
  const cleanMessages = (messages || [])
    .filter((m) => m && m.content && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content) }));

  if (cleanMessages.length === 0) {
    throw new Error('Aucun message à envoyer');
  }

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model: (model || 'claude-haiku-4-5').trim(),
      system: systemPrompt || undefined,
      messages: cleanMessages,
      max_tokens: maxTokens || 70,
      temperature: Number.isFinite(temperature) ? temperature : 0.7
    }),
    signal
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    let errJson = null;
    try { errJson = JSON.parse(errText); } catch {}
    throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
  }

  const data = await resp.json();
  const rawText = (data?.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();

  return {
    skip: false,
    heard: '',
    reply: enforceConciseSpokenReply(rawText, maxTokens),
    usage: {
      inputTokens: data?.usage?.input_tokens || 0,
      outputTokens: data?.usage?.output_tokens || 0
    }
  };
}

async function callOpenAiCompatChat({ provider, apiKey, baseUrl, model, systemPrompt, messages, maxTokens, temperature, signal }) {
  let endpoint = OPENAI_COMPAT_ENDPOINTS[provider];
  if (!endpoint) {
    const cleanBase = String(baseUrl || 'http://localhost:11434/v1').trim().replace(/\/+$/, '');
    endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && apiKey.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/ZIOTI/FreePad';
    headers['X-Title'] = 'FreePad AI Call';
  }

  const fullMessages = [];
  if (systemPrompt && systemPrompt.trim()) {
    fullMessages.push({ role: 'system', content: systemPrompt.trim() });
  }
  for (const m of (messages || [])) {
    if (!m?.content) continue;
    fullMessages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content) });
  }

  const cleanModel = String(model || '').trim();
  const isReasoning = isReasoningModelId(cleanModel);
  // Reasoning models (e.g. Groq openai/gpt-oss-20b) share the output budget between thinking & final answer!
  // A tiny max_tokens=50 causes empty content ("") with finish_reason="length".
  const effectiveMaxTokens = isReasoning ? Math.max(512, Number(maxTokens) || 50) : (Number(maxTokens) || 50);

  const makePayload = ({
    useMaxCompletionTokens = false,
    includeReasoningEffort = false,
    includePenalties = false
  } = {}) => {
    const payload = {
      model: cleanModel,
      messages: fullMessages,
      temperature: Number.isFinite(temperature) ? temperature : 0.7
    };
    if (useMaxCompletionTokens) {
      payload.max_completion_tokens = effectiveMaxTokens;
    } else {
      payload.max_tokens = effectiveMaxTokens;
    }
    if (includeReasoningEffort && provider === 'groq') {
      payload.reasoning_effort = 'low';
    }
    if (includePenalties && provider !== 'custom') {
      payload.frequency_penalty = 0.6;
      payload.presence_penalty = 0.3;
    }
    return payload;
  };

  let useMaxComp = isReasoning && (provider === 'groq' || provider === 'openai');
  let useEffort = isReasoning && provider === 'groq';
  let usePenalties = provider === 'groq' || provider === 'openai' || provider === 'grok';

  let resp = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(makePayload({
      useMaxCompletionTokens: useMaxComp,
      includeReasoningEffort: useEffort,
      includePenalties: usePenalties
    })),
    signal
  });

  if (!resp.ok && resp.status === 400) {
    const errText = await resp.text().catch(() => '');
    const retryComp = /max_completion_tokens/i.test(errText) ? true : useMaxComp;
    const retryEffort = /reasoning_effort/i.test(errText) ? false : useEffort;
    const retryPenalties = /frequency_penalty|presence_penalty/i.test(errText) ? false : usePenalties;
    if (retryComp !== useMaxComp || retryEffort !== useEffort || retryPenalties !== usePenalties) {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(makePayload({
          useMaxCompletionTokens: retryComp,
          includeReasoningEffort: retryEffort,
          includePenalties: retryPenalties
        })),
        signal
      });
    } else {
      let errJson = null;
      try { errJson = JSON.parse(errText); } catch {}
      throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
    }
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    let errJson = null;
    try { errJson = JSON.parse(errText); } catch {}
    throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
  }

  const data = await resp.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  const rawText = Array.isArray(content)
    ? content.map((c) => (typeof c === 'string' ? c : (c?.text || ''))).join('')
    : String(content || '');

  const reply = enforceConciseSpokenReply(rawText, maxTokens);
  if (!reply) {
    const reason = choice?.finish_reason || 'empty';
    const rTokens = data?.usage?.completion_tokens_details?.reasoning_tokens || 0;
    throw new Error(
      `Réponse vide de ${cleanModel} (finish=${reason}${rTokens ? `, reasoning=${rTokens} tok` : ''}). Essaie un autre modèle ou augmente les tokens max.`
    );
  }

  return {
    skip: false,
    heard: '',
    reply,
    usage: {
      inputTokens: data?.usage?.prompt_tokens || 0,
      outputTokens: data?.usage?.completion_tokens || 0
    }
  };
}

ipcMain.handle('ai-call-abort', async (event, { requestId } = {}) => {
  try {
    if (requestId) {
      const ctrl = aiCallControllers.get(requestId);
      if (ctrl) {
        ctrl.abort(new Error('Annulé par l\'utilisateur'));
        aiCallControllers.delete(requestId);
      }
    } else {
      for (const [, ctrl] of aiCallControllers) {
        try { ctrl.abort(new Error('Annulé par l\'utilisateur')); } catch {}
      }
      aiCallControllers.clear();
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('ai-call-chat', async (event, payload = {}) => {
  const {
    requestId,
    provider = 'gemini',
    apiKey = '',
    baseUrl = '',
    model = '',
    systemPrompt = '',
    messages = [],
    maxTokens = 70,
    temperature = 0.7,
    audioBytes = null,
    wakeMode = 'continuous',
    wakeWords = []
  } = payload;

  const startedAt = Date.now();
  const abort = createAbortHandle(requestId, 20000);
  try {
    const cleanKey = String(apiKey || '').trim();
    if (provider !== 'custom' && !cleanKey) {
      throw new Error(`Clé API manquante pour ${provider}`);
    }
    const audioWavBytes = audioBytes ? toBuffer(audioBytes) : null;
    let res;
    if (provider === 'gemini') {
      res = await callGeminiChat({
        apiKey: cleanKey,
        model,
        systemPrompt,
        messages,
        maxTokens: Math.max(20, Math.min(400, Number(maxTokens) || 70)),
        temperature: Number(temperature),
        audioWavBytes,
        wakeMode,
        wakeWords,
        signal: abort.signal
      });
    } else if (provider === 'claude') {
      res = await callClaudeChat({
        apiKey: cleanKey,
        model,
        systemPrompt,
        messages,
        maxTokens: Math.max(20, Math.min(400, Number(maxTokens) || 70)),
        temperature: Number(temperature),
        signal: abort.signal
      });
    } else {
      res = await callOpenAiCompatChat({
        provider,
        apiKey: cleanKey,
        baseUrl,
        model,
        systemPrompt,
        messages,
        maxTokens: Math.max(20, Math.min(400, Number(maxTokens) || 70)),
        temperature: Number(temperature),
        signal: abort.signal
      });
    }

    return {
      success: true,
      skip: !!res.skip,
      heard: res.heard || '',
      reply: res.reply || '',
      usage: res.usage || { inputTokens: 0, outputTokens: 0 },
      latencyMs: Date.now() - startedAt
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError' || abort.signal.aborted;
    return {
      success: false,
      aborted: isAbort,
      error: isAbort ? 'Requête annulée' : (err?.message || 'Erreur API IA'),
      latencyMs: Date.now() - startedAt
    };
  } finally {
    abort.cleanup();
  }
});

ipcMain.handle('ai-call-transcribe', async (event, payload = {}) => {
  const {
    requestId,
    sttProvider = 'groq',
    apiKey = '',
    baseUrl = '',
    model = '',
    language = 'fr',
    audioBytes = null
  } = payload;

  const startedAt = Date.now();
  const abort = createAbortHandle(requestId, 18000);
  try {
    const wavBuf = toBuffer(audioBytes);
    if (!wavBuf || wavBuf.byteLength < 1000) {
      return { success: true, text: '', skip: true, latencyMs: Date.now() - startedAt };
    }
    const cleanKey = String(apiKey || '').trim();
    if (sttProvider !== 'custom' && !cleanKey) {
      throw new Error(`Clé API STT manquante pour ${sttProvider}`);
    }

    let text = '';
    if (sttProvider === 'deepgram') {
      const dgModel = (model || 'nova-3').trim();
      const url = `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(dgModel)}&language=${encodeURIComponent(language || 'fr')}&smart_format=true&punctuate=true`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Token ${cleanKey}`,
          'Content-Type': 'audio/wav'
        },
        body: wavBuf,
        signal: abort.signal
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        let errJson = null;
        try { errJson = JSON.parse(errText); } catch {}
        throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
      }
      const data = await resp.json();
      text = data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
    } else {
      let endpoint = 'https://api.groq.com/openai/v1/audio/transcriptions';
      let sttModel = 'whisper-large-v3-turbo';
      if (sttProvider === 'openai') {
        endpoint = 'https://api.openai.com/v1/audio/transcriptions';
        sttModel = 'whisper-1';
      } else if (sttProvider === 'custom') {
        const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
        if (!cleanBase) throw new Error('URL STT personnalisée manquante');
        endpoint = cleanBase.endsWith('/audio/transcriptions') ? cleanBase : `${cleanBase}/audio/transcriptions`;
        sttModel = 'whisper-1';
      }
      if (model && model.trim()) sttModel = model.trim();

      const form = new FormData();
      form.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'speech.wav');
      form.append('model', sttModel);
      if (language) form.append('language', language);
      form.append('response_format', 'json');

      const headers = {};
      if (cleanKey) headers['Authorization'] = `Bearer ${cleanKey}`;

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal: abort.signal
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        let errJson = null;
        try { errJson = JSON.parse(errText); } catch {}
        throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
      }
      const data = await resp.json();
      text = data?.text || '';
    }

    const cleanText = String(text || '').trim();
    const skip = isLikelySilenceHallucination(cleanText);
    return {
      success: true,
      text: skip ? '' : cleanText,
      rawText: cleanText,
      skip,
      latencyMs: Date.now() - startedAt
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError' || abort.signal.aborted;
    return {
      success: false,
      aborted: isAbort,
      error: isAbort ? 'Transcription annulée' : (err?.message || 'Erreur STT'),
      latencyMs: Date.now() - startedAt
    };
  } finally {
    abort.cleanup();
  }
});

ipcMain.handle('ai-call-tts', async (event, payload = {}) => {
  const {
    requestId,
    engine = 'neural',
    text = '',
    voice = 'fr-FR-RemyMultilingualNeural',
    apiKey = '',
    elevenModelId = 'eleven_flash_v2_5',
    stability = 0.5,
    similarityBoost = 0.75
  } = payload;

  const startedAt = Date.now();
  const cleanText = sanitizeSpokenReply(text);
  if (!cleanText) return { success: false, error: 'Texte vide' };

  const abort = createAbortHandle(requestId, 18000);
  let tempDir = null;
  try {
    // 1. ELEVENLABS PRO (Direct memory buffer, zero disk write, ultra-fast Flash v2.5)
    if (engine === 'elevenlabs') {
      const cleanKey = String(apiKey || '').trim();
      if (!cleanKey) throw new Error('Clé API ElevenLabs manquante');
      if (!voice) throw new Error('Sélectionnez une voix ElevenLabs');
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?optimize_streaming_latency=3`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'xi-api-key': cleanKey,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg'
        },
        body: JSON.stringify({
          text: cleanText,
          model_id: elevenModelId || 'eleven_flash_v2_5',
          voice_settings: {
            stability: Number.isFinite(Number(stability)) ? Number(stability) : 0.5,
            similarity_boost: Number.isFinite(Number(similarityBoost)) ? Number(similarityBoost) : 0.75
          }
        }),
        signal: abort.signal
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        let errJson = null;
        try { errJson = JSON.parse(errText); } catch {}
        throw new Error(extractApiErrorMessage(errJson, errText, resp.status));
      }
      const arr = await resp.arrayBuffer();
      return {
        success: true,
        audioBytes: new Uint8Array(arr),
        mimeType: 'audio/mpeg',
        engine: 'elevenlabs',
        chars: cleanText.length,
        latencyMs: Date.now() - startedAt
      };
    }

    // 2. MICROSOFT NEURAL HD (Persistent WebSocket + in-memory stream: ~200ms, ZERO disk I/O!)
    const { MsEdgeTTS } = getMsEdgeModule();
    if (MsEdgeTTS) {
      const targetVoice = voice || 'fr-FR-RemyMultilingualNeural';
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const tts = await getWarmEdgeTts(targetVoice);
          if (!tts) break;
          const buf = await synthesizeEdgeStreamToBuffer(tts, cleanText, abort.signal);
          if (abort.signal.aborted) throw new Error('Synthèse annulée');
          return {
            success: true,
            audioBytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
            mimeType: 'audio/mpeg',
            engine: 'neural',
            chars: cleanText.length,
            latencyMs: Date.now() - startedAt
          };
        } catch (neuralErr) {
          if (abort.signal.aborted) throw neuralErr;
          closeWarmEdgeTts();
          if (attempt === 1) {
            console.warn('[AI Call TTS] Edge Neural fallback:', neuralErr.message);
          }
        }
      }
    }

    // 3. Google fallback if Edge TTS temporarily fails
    const snippet = cleanText.slice(0, 180);
    const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(snippet)}&tl=fr&client=tw-ob`;
    const resp = await fetch(ttsUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: abort.signal
    });
    if (!resp.ok) throw new Error(`Google TTS HTTP ${resp.status}`);
    const arr = await resp.arrayBuffer();
    return {
      success: true,
      audioBytes: new Uint8Array(arr),
      mimeType: 'audio/mpeg',
      engine: 'google',
      chars: snippet.length,
      latencyMs: Date.now() - startedAt
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError' || abort.signal.aborted;
    return {
      success: false,
      aborted: isAbort,
      error: isAbort ? 'Synthèse annulée' : (err?.message || 'Erreur synthèse vocale'),
      latencyMs: Date.now() - startedAt
    };
  } finally {
    if (tempDir) {
      fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    abort.cleanup();
  }
});

// ==========================================
// 3. MYINSTANTS FULL API SCRAPER (abdipr/myinstants-api)
// ==========================================
async function scrapeMyInstantsPage(url) {
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    }
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const html = await resp.text();
  const sounds = [];

  const regex = /<button class="small-button"[^>]*onclick="play\('([^']+\.mp3)'[^"]*"[^>]*>[\s\S]*?<a href="([^"]+)" class="instant-link[^"]*">([^<]+)<\/a>/g;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const mp3 = m[1].startsWith('http') ? m[1] : `https://www.myinstants.com${m[1]}`;
    const pageUrl = m[2].startsWith('http') ? m[2] : `https://www.myinstants.com${m[2]}`;
    const title = m[3].trim();
    sounds.push({
      id: `instant-${Math.random().toString(36).slice(2, 9)}`,
      title,
      url: mp3,
      pageUrl,
      duration: '0:02',
      category: 'MyInstants'
    });
  }
  return sounds;
}

ipcMain.handle('search-myinstants', async (event, { query, page = 1 }) => {
  try {
    const url = `https://www.myinstants.com/en/search/?name=${encodeURIComponent(query)}&page=${page}`;
    const sounds = await scrapeMyInstantsPage(url);
    return { success: true, sounds, page, query };
  } catch (err) {
    return { success: false, error: err.message, sounds: [] };
  }
});

ipcMain.handle('get-trending-myinstants', async (event, { page = 1 }) => {
  try {
    const url = `https://www.myinstants.com/en/index/fr/?page=${page}`;
    const sounds = await scrapeMyInstantsPage(url);
    return { success: true, sounds, page };
  } catch (err) {
    return { success: false, error: err.message, sounds: [] };
  }
});

ipcMain.handle('get-best-myinstants', async (event, { page = 1 }) => {
  try {
    const url = `https://www.myinstants.com/en/favorites/?page=${page}`;
    const sounds = await scrapeMyInstantsPage(url);
    return { success: true, sounds, page };
  } catch (err) {
    return { success: false, error: err.message, sounds: [] };
  }
});

ipcMain.handle('get-recent-myinstants', async (event, { page = 1 }) => {
  try {
    const url = `https://www.myinstants.com/en/recent/?page=${page}`;
    const sounds = await scrapeMyInstantsPage(url);
    return { success: true, sounds, page };
  } catch (err) {
    return { success: false, error: err.message, sounds: [] };
  }
});

// ==========================================
// 4. VOICEMOD TUNA SOUNDBOARD API & LOGO CACHE
// ==========================================
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

function getImageExtFromResponse(imageUrl, contentType = '') {
  try {
    const pathname = new URL(imageUrl).pathname || '';
    const ext = path.extname(pathname).toLowerCase();
    if (ALLOWED_IMAGE_EXTS.has(ext)) return ext;
  } catch {}
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('png')) return '.png';
  if (ct.includes('gif')) return '.gif';
  return '.jpg';
}

function parseDurationToSeconds(durationStr) {
  if (typeof durationStr === 'number' && Number.isFinite(durationStr) && durationStr > 0) {
    return durationStr;
  }
  if (!durationStr || typeof durationStr !== 'string') return null;
  const trimmed = durationStr.trim();
  if (!trimmed || trimmed === '...') return null;
  const parts = trimmed.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function normalizeVoicemodTitle(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

function extractVoicemodSoundId(sourceUrl) {
  if (!sourceUrl || typeof sourceUrl !== 'string') return null;
  const match = sourceUrl.match(/voicemod\.net\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i);
  return match ? match[1] : null;
}

function pickBestVoicemodMatch(items, title, targetSec) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const rawTitle = String(title || '').trim();
  const targetNorm = normalizeVoicemodTitle(rawTitle);
  const targetLoose = targetNorm.replace(/[^a-z0-9]+/g, ' ').trim();
  if (!targetNorm) return null;

  let best = null;
  let bestScore = -Infinity;

  for (const item of items) {
    const imgUrl = item?.thumbnailM || item?.imagePath || item?.thumbnailS;
    if (!imgUrl || typeof imgUrl !== 'string') continue;

    const itemRawTitle = String(item.title || '').trim();
    const itemNorm = normalizeVoicemodTitle(itemRawTitle);
    const itemLoose = itemNorm.replace(/[^a-z0-9]+/g, ' ').trim();
    const itemSec = item.properties?.duration ? item.properties.duration / 1000 : null;
    const durDiff = (targetSec !== null && itemSec !== null) ? Math.abs(targetSec - itemSec) : null;

    const exactTitle = itemNorm === targetNorm;
    const looseTitle = !exactTitle && itemLoose === targetLoose && targetLoose.length > 0;
    const containsTitle = !exactTitle && !looseTitle && targetLoose.length >= 4 && itemLoose.includes(targetLoose);

    // Gate out weak matches so we never attach an unrelated logo
    if (exactTitle || looseTitle) {
      if (durDiff !== null && durDiff > 2.5) continue;
    } else if (containsTitle) {
      if (durDiff === null || durDiff > 1.0) continue;
    } else {
      continue;
    }

    let score = 0;
    if (exactTitle) score += 1000;
    else if (looseTitle) score += 800;
    else score += 450;

    if (itemRawTitle === rawTitle) score += 150;

    if (durDiff !== null) {
      if (durDiff <= 0.6) score += 500;
      else if (durDiff <= 1.2) score += 350;
      else if (durDiff <= 2.2) score += 180;
    }

    const plays = item.stats?.playedCount || 0;
    score += Math.min(50, Math.log10(plays + 1) * 8);

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  return best;
}

async function downloadSoundImageToCache(imageUrl, titleHint = 'voicemod') {
  if (!imageUrl || typeof imageUrl !== 'string' || !/^https?:\/\//i.test(imageUrl)) {
    return { success: false, error: 'URL image invalide' };
  }

  const imagesDir = path.join(app.getPath('userData'), 'sounds', 'images');
  if (!fs.existsSync(imagesDir)) {
    fs.mkdirSync(imagesDir, { recursive: true });
  }

  const hash = crypto.createHash('sha1').update(imageUrl).digest('hex').slice(0, 12);
  const safeName = String(titleHint || 'voicemod')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 28) || 'voicemod';

  // Reuse cached file if already downloaded for this URL
  const existing = fs.readdirSync(imagesDir).find((f) => f.includes(`_${hash}.`));
  if (existing) {
    const existingPath = path.join(imagesDir, existing);
    try {
      if (fs.statSync(existingPath).size > 0) {
        return { success: true, imagePath: existingPath, remoteImageUrl: imageUrl };
      }
    } catch {}
  }

  const resp = await fetch(imageUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }
  });
  if (!resp.ok) {
    throw new Error(`HTTP image error ${resp.status}`);
  }

  const contentType = resp.headers.get('content-type') || '';
  if (contentType && !contentType.toLowerCase().startsWith('image/')) {
    throw new Error(`Type de fichier non-image: ${contentType}`);
  }

  const arrayBuffer = await resp.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) {
    throw new Error('Taille image invalide');
  }

  const ext = getImageExtFromResponse(imageUrl, contentType);
  const fileName = `${safeName}_${hash}${ext}`;
  const imagePath = path.join(imagesDir, fileName);
  fs.writeFileSync(imagePath, buffer);

  return { success: true, imagePath, remoteImageUrl: imageUrl };
}

ipcMain.handle('search-voicemod', async (event, { query = '', page = 1, size = 24 }) => {
  try {
    const cleanQuery = query ? query.trim() : '';
    const url = `https://tuna-api.voicemod.net/v1/sounds/search?search=${encodeURIComponent(cleanQuery)}&page=${page}&size=${size}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    if (!resp.ok) throw new Error(`Voicemod API returned status ${resp.status}`);
    const data = await resp.json();
    const sounds = (data.items || []).map((item) => {
      const durSec = item.properties?.duration ? Math.round(item.properties.duration / 1000) : 3;
      const m = Math.floor(durSec / 60);
      const s = durSec % 60;
      return {
        id: `voicemod-${item.id}`,
        voicemodId: item.id,
        title: item.title,
        url: item.path,
        oggUrl: item.oggPath,
        image: item.thumbnailM || item.imagePath || item.thumbnailS,
        imageFull: item.imagePath || item.thumbnailM || item.thumbnailS,
        duration: `${m}:${s < 10 ? '0' : ''}${s}`,
        category: item.category ? (item.category.charAt(0).toUpperCase() + item.category.slice(1)) : 'Voicemod',
        likes: item.social?.likeCount || 0,
        downloads: item.stats?.downloadCount || 0,
        plays: item.stats?.playedCount || 0,
        tags: item.tags || []
      };
    });
    return {
      success: true,
      sounds,
      total: data.total || 0,
      page: data.page || page,
      lastPage: data.lastPage || 1
    };
  } catch (err) {
    console.error('search-voicemod error:', err.message);
    return { success: false, error: err.message, sounds: [] };
  }
});

ipcMain.handle('save-sound-image', async (event, { imageUrl, title }) => {
  try {
    return await downloadSoundImageToCache(imageUrl, title);
  } catch (err) {
    console.warn('save-sound-image error:', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('resolve-voicemod-image', async (event, { title, duration, sourceUrl, voicemodId }) => {
  try {
    let matchedItem = null;
    const directId = voicemodId || extractVoicemodSoundId(sourceUrl);

    if (directId) {
      try {
        const directResp = await fetch(`https://tuna-api.voicemod.net/v1/sounds/${encodeURIComponent(directId)}`, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        if (directResp.ok) {
          const item = await directResp.json();
          if (item && (item.thumbnailM || item.imagePath || item.thumbnailS)) {
            matchedItem = item;
          }
        }
      } catch (e) {
        console.warn('resolve-voicemod-image direct lookup warning:', e.message);
      }
    }

    if (!matchedItem && title && String(title).trim()) {
      const targetSec = parseDurationToSeconds(duration);
      const searchUrl = `https://tuna-api.voicemod.net/v1/sounds/search?search=${encodeURIComponent(String(title).trim())}&page=1&size=30`;
      const resp = await fetch(searchUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      if (resp.ok) {
        const data = await resp.json();
        matchedItem = pickBestVoicemodMatch(data.items || [], title, targetSec);
      }
    }

    if (!matchedItem) {
      return { success: false, notFound: true };
    }

    const remoteImageUrl = matchedItem.thumbnailM || matchedItem.imagePath || matchedItem.thumbnailS;
    if (!remoteImageUrl) {
      return { success: false, notFound: true };
    }

    let imagePath = '';
    try {
      const cached = await downloadSoundImageToCache(remoteImageUrl, matchedItem.title || title);
      if (cached?.success && cached.imagePath) {
        imagePath = cached.imagePath;
      }
    } catch (cacheErr) {
      console.warn('resolve-voicemod-image cache warning:', cacheErr.message);
    }

    return {
      success: true,
      imagePath,
      remoteImageUrl,
      voicemodId: matchedItem.id || directId || '',
      sourceUrl: matchedItem.path || sourceUrl || ''
    };
  } catch (err) {
    console.warn('resolve-voicemod-image error:', err.message);
    return { success: false, error: err.message };
  }
});

// ==========================================
// 5. INSTANT REPLAY / CLIPPER DISCORD (5S)
// ==========================================
// HOTKEYS: INSTANT REPLAY (F8), INSTANT REMIX (F7), VOICE CHANGER (F6)
// ==========================================
let currentReplayHotkey = 'F8';
let currentRemixHotkey = 'F7';
let currentVoiceChangerHotkey = 'F6';
let currentAiCallHotkey = 'F9';

function registerInstantReplayHotkey(key = 'F8') {
  try {
    if (currentReplayHotkey) {
      try { globalShortcut.unregister(currentReplayHotkey); } catch (e) {}
    }
    const registered = globalShortcut.register(key, () => {
      if (isUpdateLocked()) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('trigger-instant-replay', { duration: 5 });
      }
    });
    if (registered) {
      currentReplayHotkey = key;
    }
    return registered;
  } catch (err) {
    console.warn('Could not register instant replay hotkey:', err.message);
    return false;
  }
}

function registerInstantRemixHotkey(key = 'F7') {
  try {
    if (currentRemixHotkey) {
      try { globalShortcut.unregister(currentRemixHotkey); } catch (e) {}
    }
    const registered = globalShortcut.register(key, () => {
      if (isUpdateLocked()) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('trigger-instant-remix');
      }
    });
    if (registered) {
      currentRemixHotkey = key;
    }
    return registered;
  } catch (err) {
    console.warn('Could not register instant remix hotkey:', err.message);
    return false;
  }
}

function registerVoiceChangerHotkey(key = 'F6') {
  try {
    if (currentVoiceChangerHotkey) {
      try { globalShortcut.unregister(currentVoiceChangerHotkey); } catch (e) {}
    }
    const registered = globalShortcut.register(key, () => {
      if (isUpdateLocked()) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('trigger-voice-changer');
      }
    });
    if (registered) {
      currentVoiceChangerHotkey = key;
    }
    return registered;
  } catch (err) {
    console.warn('Could not register voice changer hotkey:', err.message);
    return false;
  }
}

function registerAiCallHotkey(key = 'F9') {
  const toElectronKey = (k) => String(k || 'F9')
    .replace(/Ctrl/g, 'CommandOrControl')
    .replace(/Win/g, 'Super')
    .replace(/ \+ /g, '+');
  try {
    if (currentAiCallHotkey) {
      try { globalShortcut.unregister(toElectronKey(currentAiCallHotkey)); } catch (e) {}
    }
    const electronKey = toElectronKey(key);
    const registered = globalShortcut.register(electronKey, () => {
      if (isUpdateLocked()) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('trigger-ai-call-toggle');
      }
    });
    if (registered) {
      currentAiCallHotkey = key;
    }
    return registered;
  } catch (err) {
    console.warn('Could not register AI call hotkey:', err.message);
    return false;
  }
}

function ensureGlobalHotkeysRegistered() {
  if (hotkeysRegistered || isUpdateLocked() || !app.isReady()) return;
  registerInstantReplayHotkey(currentReplayHotkey || 'F8');
  registerInstantRemixHotkey(currentRemixHotkey || 'F7');
  registerVoiceChangerHotkey(currentVoiceChangerHotkey || 'F6');
  registerAiCallHotkey(currentAiCallHotkey || 'F9');
  hotkeysRegistered = true;
}

ipcMain.handle('set-ai-call-hotkey', (event, { hotkey }) => {
  if (isUpdateLocked()) return { success: false, hotkey: currentAiCallHotkey };
  const success = registerAiCallHotkey(hotkey);
  return { success, hotkey: currentAiCallHotkey };
});

ipcMain.handle('set-replay-hotkey', (event, { hotkey }) => {
  if (isUpdateLocked()) return { success: false, hotkey: currentReplayHotkey };
  const success = registerInstantReplayHotkey(hotkey);
  return { success, hotkey: currentReplayHotkey };
});

ipcMain.handle('set-remix-hotkey', (event, { hotkey }) => {
  if (isUpdateLocked()) return { success: false, hotkey: currentRemixHotkey };
  const success = registerInstantRemixHotkey(hotkey);
  return { success, hotkey: currentRemixHotkey };
});

ipcMain.handle('set-voice-changer-hotkey', (event, { hotkey }) => {
  if (isUpdateLocked()) return { success: false, hotkey: currentVoiceChangerHotkey };
  const success = registerVoiceChangerHotkey(hotkey);
  return { success, hotkey: currentVoiceChangerHotkey };
});

// NATIVE WINDOWS WASAPI LOOPBACK (DISCORD & SYSTEM AUDIO)
ipcMain.handle('start-instant-replay', async () => {
  try {
    const res = await sendApoCommand('START_REPLAY');
    return { success: res.success && res.response === 'REPLAY_STARTED' };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('stop-instant-replay', async () => {
  try {
    const res = await sendApoCommand('STOP_REPLAY');
    return { success: res.success && res.response === 'REPLAY_STOPPED' };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('get-replay-status', async () => {
  try {
    const res = await sendApoCommand('STATUS_REPLAY');
    if (res.success && res.response) {
      const clean = res.response.replace(/^\uFEFF/, '').trim();
      const json = JSON.parse(clean);
      return { success: true, ...json };
    }
  } catch (e) {}
  return { success: false, active: false };
});

ipcMain.handle('clip-instant-replay', async (event, { seconds = 5, title = null, includeMic = true }) => {
  try {
    const clipsDir = path.join(app.getPath('userData'), 'sounds', 'clips');
    if (!fs.existsSync(clipsDir)) {
      fs.mkdirSync(clipsDir, { recursive: true });
    }

    const timestamp = Date.now();
    const safeTitle = (title || 'clip_discord')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .slice(0, 30);
    const fileName = `${safeTitle}_${timestamp}.wav`;
    const filePath = path.join(clipsDir, fileName);

    const micFlag = (includeMic !== false) ? 1 : 0;
    // Call native Windows WASAPI loopback engine (mixes mic if micFlag is 1 - Fait par zioti)
    const res = await sendApoCommand(`CLIP_REPLAY ${seconds} ${filePath} ${micFlag}`);
    if (res.success && res.response && res.response.startsWith('CLIP_OK')) {
      const buffer = fs.readFileSync(filePath);
      const base64Data = buffer.toString('base64');
      const dataUrl = `data:audio/wav;base64,${base64Data}`;
      const m = Math.floor(seconds / 60);
      const s = Math.floor(seconds % 60);
      const durationFormatted = `${m}:${s < 10 ? '0' : ''}${s}`;

      return {
        success: true,
        filePath,
        dataUrl,
        title: title || `🗣️ Clip Discord ${new Date().toLocaleTimeString('fr-FR')}`,
        duration: durationFormatted,
        includedMic: includeMic !== false
      };
    } else {
      return { success: false, error: res.response || res.error || "Échec capture loopback" };
    }
  } catch (err) {
    console.error('clip-instant-replay error:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('set-replay-include-mic', async (event, { includeMic = true }) => {
  try {
    const res = await sendApoCommand(`SET_REPLAY_INCLUDE_MIC ${includeMic ? 1 : 0}`);
    return { success: res.success };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('save-recorded-clip', async (event, { base64Data, title, durationSeconds }) => {
  try {
    const clipsDir = path.join(app.getPath('userData'), 'sounds', 'clips');
    if (!fs.existsSync(clipsDir)) {
      fs.mkdirSync(clipsDir, { recursive: true });
    }

    const timestamp = Date.now();
    const safeTitle = (title || 'clip_discord')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .slice(0, 30);
    const fileName = `${safeTitle}_${timestamp}.wav`;
    const filePath = path.join(clipsDir, fileName);

    const buffer = Buffer.from(base64Data, 'base64');
    fs.writeFileSync(filePath, buffer);

    const dataUrl = `data:audio/wav;base64,${base64Data}`;
    const dur = durationSeconds || 5;
    const m = Math.floor(dur / 60);
    const s = Math.floor(dur % 60);
    const durationFormatted = `${m}:${s < 10 ? '0' : ''}${s}`;

    return {
      success: true,
      filePath,
      dataUrl,
      title: title || `🗣️ Clip Discord ${new Date().toLocaleTimeString('fr-FR')}`,
      duration: durationFormatted
    };
  } catch (err) {
    console.error('save-recorded-clip error:', err.message);
    return { success: false, error: err.message };
  }
});

// ==========================================
// EXPORT / DOWNLOAD CLIPS & SOUNDS TO PC (FAIT PAR ZIOTI)
// ==========================================
ipcMain.handle('export-audio-file', async (event, { filePath, dataUrl, title, ext = 'wav' }) => {
  try {
    const cleanTitle = (title || 'clip_freepad')
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim()
      .slice(0, 60);
    const safeExt = (ext || 'wav').toLowerCase().replace(/^\./, '');
    const defaultFileName = cleanTitle.toLowerCase().endsWith(`.${safeExt}`)
      ? cleanTitle
      : `${cleanTitle}.${safeExt}`;

    const downloadsDir = app.getPath('downloads');
    const defaultPath = path.join(downloadsDir, defaultFileName);

    const { canceled, filePath: targetPath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Enregistrer le clip audio sur votre PC — Fait par zioti',
      defaultPath,
      filters: [
        { name: 'Fichier Audio (*.wav, *.mp3)', extensions: ['wav', 'mp3', 'ogg', 'm4a'] },
        { name: 'Tous les fichiers (*.*)', extensions: ['*'] }
      ]
    });

    if (canceled || !targetPath) {
      return { success: false, canceled: true };
    }

    // 1. If physical filePath exists on disk
    if (filePath && fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, targetPath);
      return { success: true, savedPath: targetPath, fileName: path.basename(targetPath) };
    }

    // 2. If dataUrl (base64)
    if (dataUrl && dataUrl.startsWith('data:')) {
      const parts = dataUrl.split(',');
      if (parts.length > 1) {
        const buffer = Buffer.from(parts[1], 'base64');
        fs.writeFileSync(targetPath, buffer);
        return { success: true, savedPath: targetPath, fileName: path.basename(targetPath) };
      }
    }

    // 3. If dataUrl is a local file path
    if (dataUrl && fs.existsSync(dataUrl)) {
      fs.copyFileSync(dataUrl, targetPath);
      return { success: true, savedPath: targetPath, fileName: path.basename(targetPath) };
    }

    // 4. If dataUrl is an HTTP/HTTPS url
    if (dataUrl && (dataUrl.startsWith('http://') || dataUrl.startsWith('https://'))) {
      const resp = await fetch(dataUrl);
      if (!resp.ok) throw new Error(`HTTP error ${resp.status}`);
      const arrayBuffer = await resp.arrayBuffer();
      fs.writeFileSync(targetPath, Buffer.from(arrayBuffer));
      return { success: true, savedPath: targetPath, fileName: path.basename(targetPath) };
    }

    return { success: false, error: "Fichier audio introuvable" };
  } catch (err) {
    console.error('export-audio-file error:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('open-clips-folder', async () => {
  try {
    const clipsDir = path.join(app.getPath('userData'), 'sounds', 'clips');
    if (!fs.existsSync(clipsDir)) {
      fs.mkdirSync(clipsDir, { recursive: true });
    }
    await shell.openPath(clipsDir);
    return { success: true, path: clipsDir };
  } catch (err) {
    console.error('open-clips-folder error:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('show-item-in-folder', async (event, { filePath }) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return { success: true };
    }
    return { success: false, error: "Fichier introuvable sur le disque" };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ==========================================
// 6. DIRECT MEDIA IMPORTER (YOUTUBE, TIKTOK, SHORTS, TWITTER/X, MP4) & AUDIO TRIMMER
// ==========================================
ipcMain.handle('get-media-info', async (event, { url }) => {
  try {
    if (!url || !url.trim()) throw new Error("URL invalide ou vide");
    const cleanUrl = url.trim();

    // Check if direct audio or video file
    if (/\.(mp3|wav|ogg|m4a|aac|flac|mp4|webm)($|\?)/i.test(cleanUrl)) {
      const fileName = path.basename(cleanUrl.split('?')[0]);
      return {
        success: true,
        info: {
          id: 'direct-media',
          title: decodeURIComponent(fileName.replace(/\.[^/.]+$/, '')),
          duration: 0,
          durationFormatted: '0:00',
          thumbnail: null,
          uploader: 'Lien direct média',
          url: cleanUrl,
          isDirect: true
        }
      };
    }

    const ytDlp = getYtDlpPath();
    const args = [
      '--dump-json',
      '--no-playlist',
      '--no-warnings',
      cleanUrl
    ];

    return new Promise((resolve) => {
      const child = spawn(ytDlp, args, { windowsHide: true });
      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

      child.on('close', (code) => {
        if (code === 0 && stdout.trim()) {
          try {
            const data = JSON.parse(stdout.trim());
            const durationSec = Math.round(data.duration || 0);
            const m = Math.floor(durationSec / 60);
            const s = durationSec % 60;
            const durationFormatted = `${m}:${s < 10 ? '0' : ''}${s}`;

            resolve({
              success: true,
              info: {
                id: data.id || 'media',
                title: data.title || 'Extrait Audio',
                duration: durationSec,
                durationFormatted,
                thumbnail: data.thumbnail || (data.thumbnails && data.thumbnails.length > 0 ? data.thumbnails[data.thumbnails.length - 1].url : null),
                uploader: data.uploader || data.channel || 'Vidéo Web',
                url: cleanUrl,
                webpage_url: data.webpage_url || cleanUrl
              }
            });
          } catch (e) {
            resolve({ success: false, error: "Échec de lecture des données vidéo" });
          }
        } else {
          resolve({ success: false, error: stderr.trim() || `Erreur d'extraction vidéo (code ${code})` });
        }
      });

      child.on('error', (err) => {
        resolve({ success: false, error: err.message });
      });

      setTimeout(() => {
        try { child.kill(); } catch (e) {}
        resolve({ success: false, error: "Délai d'attente dépassé (timeout 30s)" });
      }, 30000);
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('download-media', async (event, { url, title, category, startTime, endTime }) => {
  try {
    if (!url || !url.trim()) throw new Error("URL invalide ou vide");
    const cleanUrl = url.trim();

    const downloadsDir = path.join(app.getPath('userData'), 'sounds', 'downloads');
    if (!fs.existsSync(downloadsDir)) {
      fs.mkdirSync(downloadsDir, { recursive: true });
    }

    const ytDlp = getYtDlpPath();
    const ffmpegPath = getFfmpegPath();
    const ffmpegDir = path.dirname(ffmpegPath);

    const timestamp = Date.now();
    const safeTitle = (title || 'son')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .slice(0, 30);
    const outputTemplate = path.join(downloadsDir, `${safeTitle}_${timestamp}_%(id)s.%(ext)s`);

    const args = [
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      '--no-playlist',
      '--no-warnings'
    ];

    if (ffmpegPath && fs.existsSync(ffmpegPath)) {
      args.push('--ffmpeg-location', ffmpegDir);
    }

    const hasStart = startTime !== undefined && startTime !== null && startTime !== '' && parseFloat(startTime) > 0;
    const hasEnd = endTime !== undefined && endTime !== null && endTime !== '' && parseFloat(endTime) > 0;

    if (hasStart || hasEnd) {
      const formatTime = (sec) => {
        const s = Math.max(0, parseFloat(sec) || 0);
        const hrs = Math.floor(s / 3600);
        const mins = Math.floor((s % 3600) / 60);
        const secs = (s % 60).toFixed(2);
        return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.padStart(5, '0')}`;
      };
      const startStr = formatTime(startTime || 0);
      const endStr = hasEnd ? formatTime(endTime) : 'inf';
      args.push('--download-sections', `*${startStr}-${endStr}`);
    }

    args.push('-o', outputTemplate);
    args.push(cleanUrl);

    return new Promise((resolve) => {
      const child = spawn(ytDlp, args, { windowsHide: true });
      let stderr = '';
      let stdout = '';

      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

      child.on('close', (code) => {
        // Look for the created audio file
        const createdFiles = fs.readdirSync(downloadsDir)
          .filter(f => f.startsWith(`${safeTitle}_${timestamp}`) && (f.endsWith('.mp3') || f.endsWith('.m4a') || f.endsWith('.wav') || f.endsWith('.opus')));

        if (createdFiles.length > 0) {
          const fileName = createdFiles[0];
          const filePath = path.join(downloadsDir, fileName);

          let durSec = 3;
          if (hasStart && hasEnd) {
            durSec = Math.max(1, Math.round(parseFloat(endTime) - parseFloat(startTime)));
          }
          const m = Math.floor(durSec / 60);
          const s = durSec % 60;
          const durationFormatted = `${m}:${s < 10 ? '0' : ''}${s}`;

          resolve({
            success: true,
            sound: {
              id: `imported-${timestamp}`,
              title: title || 'Son Téléchargé',
              url: filePath,
              filePath,
              duration: durationFormatted,
              durationSeconds: durSec,
              hotkey: '',
              category: category || 'Mes sons',
              addedOn: new Date().toISOString().split('T')[0],
              volumeMultiplier: 1.0,
              isImported: true
            }
          });
        } else {
          resolve({ success: false, error: stderr.trim() || `Échec du téléchargement audio (code ${code})` });
        }
      });

      child.on('error', (err) => {
        resolve({ success: false, error: err.message });
      });

      setTimeout(() => {
        try { child.kill(); } catch (e) {}
        resolve({ success: false, error: "Téléchargement trop long (timeout 60s)" });
      }, 60000);
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('save-trimmed-sound', async (event, { base64Data, title, durationSeconds, category }) => {
  try {
    const trimmedDir = path.join(app.getPath('userData'), 'sounds', 'trimmed');
    if (!fs.existsSync(trimmedDir)) {
      fs.mkdirSync(trimmedDir, { recursive: true });
    }

    const timestamp = Date.now();
    const safeTitle = (title || 'son_decoupe')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .slice(0, 30);
    const fileName = `${safeTitle}_${timestamp}.wav`;
    const filePath = path.join(trimmedDir, fileName);

    const buffer = Buffer.from(base64Data, 'base64');
    await fsp.writeFile(filePath, buffer);

    const dur = Math.max(1, Math.round(durationSeconds || 3));
    const m = Math.floor(dur / 60);
    const s = dur % 60;
    const durationFormatted = `${m}:${s < 10 ? '0' : ''}${s}`;

    return {
      success: true,
      sound: {
        id: `trimmed-${timestamp}`,
        title: title || `✂️ ${safeTitle}`,
        url: filePath,
        filePath,
        duration: durationFormatted,
        durationSeconds: dur,
        hotkey: '',
        category: category || 'Mes sons',
        addedOn: new Date().toISOString().split('T')[0],
        volumeMultiplier: 1.0,
        isClip: true
      }
    };
  } catch (err) {
    console.error('save-trimmed-sound error:', err.message);
    return { success: false, error: err.message };
  }
});

// ==========================================
// FREEPAD STREAM DECK MOBILE (REMOTE SERVER)
// ==========================================
function handleRemoteAction(action, payload) {
  if (isUpdateLocked() || !mainWindow || mainWindow.isDestroyed()) return;
  if (action === 'play') {
    mainWindow.webContents.send('remote-play-sound', payload.soundId);
  } else if (action === 'stop') {
    mainWindow.webContents.send('remote-stop-sound');
  } else if (action === 'clip') {
    mainWindow.webContents.send('trigger-instant-replay', { duration: payload.seconds || 5 });
  }
}

ipcMain.handle('get-remote-info', async () => {
  return await getRemoteServer().getRemoteServerInfo();
});

ipcMain.on('sync-remote-sounds', (event, { sounds, categories }) => {
  if (_remoteServer) _remoteServer.syncSounds(sounds, categories);
});

ipcMain.on('broadcast-remote-state', (event, state) => {
  if (_remoteServer) _remoteServer.broadcastRemoteState(state);
});

ipcMain.handle('toggle-remote-server', async (event, enable) => {
  const rs = getRemoteServer();
  if (enable) {
    rs.startRemoteServer(4899, handleRemoteAction);
  } else {
    rs.stopRemoteServer();
  }
  return await rs.getRemoteServerInfo();
});

app.whenReady().then(() => {
  // Scope CORS stripping strictly to external HTTP/HTTPS requests (zero overhead on local file:// loads!)
  if (session.defaultSession) {
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: ['http://*/*', 'https://*/*'] },
      (details, callback) => {
        const headers = { ...details.responseHeaders };
        headers['access-control-allow-origin'] = ['*'];
        headers['access-control-allow-methods'] = ['GET, POST, OPTIONS, HEAD'];
        headers['access-control-allow-headers'] = ['*'];
        callback({ responseHeaders: headers });
      }
    );

    // Zero-prompt Loopback Audio capture for Discord / System Sounds
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
        if (sources && sources.length > 0) {
          callback({ video: sources[0], audio: 'loopback' });
        } else {
          callback({ audio: 'loopback' });
        }
      }).catch((err) => {
        console.warn('setDisplayMediaRequestHandler error:', err.message);
        callback({});
      });
    });

    session.defaultSession.setPermissionCheckHandler(() => true);
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => callback(true));
  }

  // Create and show window FIRST for instant perceived launch!
  createWindow();

  // Defer non-critical background init until after window creation
  setImmediate(() => {
    // Only register global hotkeys if startup update check cleared the gate
    if (!SHOULD_CHECK_UPDATES || (updateState.checked && !isUpdateLocked())) {
      ensureGlobalHotkeysRegistered();
    } else {
      startupUpdateCheckPromise.then(() => {
        if (!isUpdateLocked()) ensureGlobalHotkeysRegistered();
      }).catch(() => {});
    }

    // Async binary verification & APO bridge launch (zero sync readFileSync / taskkill!)
    setupBinaries()
      .then(() => ensureApoBridgeRunning())
      .catch(() => {});

    // Start Stream Deck Mobile server lazily after first frame is underway
    try {
      getRemoteServer().startRemoteServer(4899, handleRemoteAction);
    } catch (err) {
      console.warn("Could not start remoteServer:", err.message);
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// ==========================================
// AUTO-UPDATER IPC CHANNELS
// ==========================================
ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

ipcMain.handle('get-update-state', () => {
  return updateState;
});

ipcMain.handle('check-for-updates', async () => {
  return await checkForUpdatesFast({ isStartup: false, manual: true });
});

ipcMain.handle('start-download-update', async () => {
  try {
    autoUpdaterCheckStarted = false;
    triggerAutoUpdaterCheckAndDownload();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('quit-and-install-update', () => {
  performQuitAndInstall();
});

ipcMain.handle('open-external-url', async (event, url) => {
  try {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) {
      await shell.openExternal(url);
      return { success: true };
    }
    return { success: false, error: 'URL non autorisée' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('quit-app', () => {
  app.quit();
});

app.on('will-quit', () => {
  clearAutoInstallTimer();
  if (backgroundRetryTimer) {
    clearTimeout(backgroundRetryTimer);
    backgroundRetryTimer = null;
  }
  stopBackgroundHotkeys();
  stopNativeLoopbackStream();
  closeWarmEdgeTts();
  try {
    if (_remoteServer) _remoteServer.stopRemoteServer();
  } catch (e) {}
  if (apoBridgeProcess) {
    try {
      sendApoCommand('EXIT').catch(() => {});
      apoBridgeProcess.kill();
    } catch (e) {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
