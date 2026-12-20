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

function ensureApoBridgeRunning() {
  return new Promise((resolve) => {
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
  });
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

function ensureGlobalHotkeysRegistered() {
  if (hotkeysRegistered || isUpdateLocked() || !app.isReady()) return;
  registerInstantReplayHotkey(currentReplayHotkey || 'F8');
  registerInstantRemixHotkey(currentRemixHotkey || 'F7');
  registerVoiceChangerHotkey(currentVoiceChangerHotkey || 'F6');
  hotkeysRegistered = true;
}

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
