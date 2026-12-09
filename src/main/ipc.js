'use strict';
// Everything the window may ask for. The window only sends ids and links; paths always come from the engine.
const { looksLikeFileUrl } = require('./names');

const MAX_LINKS = 200;
const KB = 1024;

function register(deps) {
  const { ipcMain, shell, dialog, nativeTheme, clipboard, engine, store, pairing, extensionDir, notify, getWindow, applySystem } = deps;
  const send = (ch, payload) => { const w = getWindow(); if (w && !w.isDestroyed()) w.webContents.send(ch, payload); };
  const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => fn(...a));
  const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 1000) : []);
  const known = new Map();

  const apply = (s) => {
    engine.configure({ maxActive: s.maxActive, connections: s.connections, speedLimit: s.speedLimitKB * KB, baseDir: s.baseDir, sortFolders: s.sortFolders,
      adaptive: s.adaptive, resumeOnStart: s.autoResume, autoRetry: s.autoRetry, maxRetries: s.maxRetries });
    if (applySystem) applySystem(s);
  };
  apply(store.get());

  engine.on('update', (items) => {
    send('dl:update', items);
    for (const it of items) {                                           // tell the user when something finishes
      if (it.state === 'completed' && known.get(it.id) && known.get(it.id) !== 'completed' && store.get().notifications) {
        notify('Download finished', it.filename, () => { const full = engine.get(it.id); if (full && full.path) shell.showItemInFolder(full.path); });
      }
      known.set(it.id, it.state);
    }
  });
  engine.on('removed', (list) => { for (const id of list) known.delete(id); send('dl:removed', list); });

  handle('dl:list', () => { const l = engine.list(); l.forEach((i) => known.set(i.id, i.state)); return l; });
  handle('dl:add', (req = {}) => {
    const urls = (Array.isArray(req.urls) ? req.urls : []).map((u) => String(u).trim()).filter(Boolean).slice(0, MAX_LINKS);
    const added = [], rejected = [];
    for (const url of urls) {
      try {
        const s = engine.add({ url, dir: typeof req.dir === 'string' && req.dir ? req.dir : null, startPaused: req.startPaused === true, connections: Number(req.connections) || 0, checksum: urls.length === 1 ? req.checksum : '' });
        known.set(s.id, s.state); added.push(s.id);
      } catch (e) { rejected.push({ url, reason: e.message }); }
    }
    return { added, rejected };
  });
  handle('dl:probe', (url) => engine.probeInfo(String(url || '')));
  handle('dl:pause', (list) => { ids(list).forEach((i) => engine.pause(i)); return true; });
  handle('dl:resume', (list) => { ids(list).forEach((i) => engine.resume(i)); return true; });
  handle('dl:retry', (list) => { ids(list).forEach((i) => engine.retry(i)); return true; });
  handle('dl:remove', async (list, deleteFile) => { for (const i of ids(list)) await engine.remove(i, { deleteFile: deleteFile === true }); return true; });
  handle('dl:prioritize', (list) => { ids(list).forEach((i) => engine.prioritize(i)); return true; });
  handle('dl:pauseAll', () => { engine.pauseAll(); return true; });
  handle('dl:resumeAll', () => { engine.resumeAll(); return true; });
  handle('dl:clearCompleted', () => engine.clearCompleted());
  handle('dl:open', async (id) => { const it = engine.get(id); return it && it.state === 'completed' && it.path ? shell.openPath(it.path) : 'The file is not available.'; });
  handle('dl:show', (id) => { const it = engine.get(id); if (it && it.path) { shell.showItemInFolder(it.path); return true; } if (it && it.dir) { shell.openPath(it.dir); return true; } return false; });
  handle('dl:copyLink', (id) => { const it = engine.get(id); if (!it) return false; clipboard.writeText(it.url); return true; });

  handle('settings:get', () => store.get());
  handle('settings:set', (p) => { const s = store.set(p); nativeTheme.themeSource = s.theme; apply(s); return s; });
  handle('pair:get', () => pairing.get());
  handle('pair:regenerate', () => pairing.regenerate());
  handle('ext:openFolder', () => shell.openPath(extensionDir));
  handle('dialog:folder', async () => { const r = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory', 'createDirectory'] }); return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]; });

  let lastClip = '';
  return {                                                               // called by main.js on a timer
    checkClipboard() {
      if (!store.get().clipboard) return;
      const t = String(clipboard.readText() || '').trim();
      if (t === lastClip) return;
      lastClip = t;
      if (looksLikeFileUrl(t)) send('clipboard:url', t);
    },
  };
}

module.exports = { register };
