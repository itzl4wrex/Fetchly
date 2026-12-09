'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, nativeTheme, shell, dialog, Menu, Tray, clipboard, Notification, nativeImage } = require('electron');
const { Engine } = require('./main/engine');
const http = require('./main/http');
const { createStore, pairingCode } = require('./main/store');
const { createApiServer } = require('./main/server');
const { register } = require('./main/ipc');

const resource = (packed, dev) => (app.isPackaged ? path.join(process.resourcesPath, packed) : path.join(__dirname, '..', dev));
let win = null, tray = null, engine = null, api = null, store = null, port = 0, quitting = false, shutDone = false;

function overlayFor(dark) { return dark ? { color: '#15171b', symbolColor: '#eceef2', height: 44 } : { color: '#f4f6f9', symbolColor: '#1b1d22', height: 44 }; }

function createWindow(hidden) {
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1100, height: 740, minWidth: 880, minHeight: 560, show: false, title: 'Fetchly',
    backgroundColor: dark ? '#15171b' : '#f4f6f9', titleBarStyle: 'hidden', titleBarOverlay: overlayFor(dark),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  if (!hidden) win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => { if (!quitting && store.get().closeToTray) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

const showWindow = () => { if (!win) createWindow(false); else { win.show(); win.focus(); } };

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(resource('icon.png', 'build/icon.png')).resize({ width: 16, height: 16 }));
    tray.setToolTip('Fetchly');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Fetchly', click: showWindow }, { label: 'Pause all', click: () => engine.pauseAll() }, { label: 'Resume all', click: () => engine.resumeAll() },
      { type: 'separator' }, { label: 'Quit', click: () => app.quit() }]));
    tray.on('click', showWindow);
  } catch { tray = null; }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    const userData = app.getPath('userData');
    store = createStore(userData, fs, { baseDir: path.join(app.getPath('downloads'), 'Fetchly') });
    const s = store.get();
    nativeTheme.themeSource = s.theme;
    engine = new Engine({ http, stateFile: path.join(userData, 'downloads.json'), settings: { baseDir: s.baseDir, sortFolders: s.sortFolders } });
    await engine.load();

    api = createApiServer({
      getToken: () => store.get().token, version: app.getVersion(),
      onAdd: (d) => engine.add({ url: d.url, filename: d.filename, referrer: d.referrer, cookies: d.cookies, userAgent: d.userAgent, startPaused: d.startPaused }),
    });
    try { port = await api.listen(s.port); if (port !== s.port) store.setPort(port); } catch { port = 0; }

    const pairing = { get: () => ({ code: pairingCode(port, store.get().token), port }), regenerate: () => { store.regenerateToken(); return pairing.get(); } };
    const ipc = register({
      ipcMain, shell, dialog, nativeTheme, clipboard, engine, store, pairing, extensionDir: resource('extension', 'extension'), getWindow: () => win,
      notify: (title, body, onClick) => { if (!Notification.isSupported()) return; const n = new Notification({ title, body }); n.on('click', onClick); n.show(); },
      applySystem: (st) => { try { app.setLoginItemSettings({ openAtLogin: !!st.startWithWindows, args: ['--hidden'] }); } catch { /* not supported */ } },
    });
    nativeTheme.on('updated', () => { if (win) { try { win.setTitleBarOverlay(overlayFor(nativeTheme.shouldUseDarkColors)); } catch { /* ignore */ } win.webContents.send('theme:changed', { dark: nativeTheme.shouldUseDarkColors }); } });
    setInterval(() => { if (win && win.isVisible()) ipc.checkClipboard(); }, 1500);
    createTray();
    createWindow(process.argv.includes('--hidden'));
  });
  app.on('before-quit', async (e) => {
    quitting = true;
    if (engine && !shutDone) {
      e.preventDefault(); shutDone = true;
      try { await engine.shutdown(); } catch { /* best effort */ }
      if (api) api.close();
      app.quit();
    }
  });
  app.on('window-all-closed', () => { if (!store || !store.get().closeToTray) app.quit(); });
}
