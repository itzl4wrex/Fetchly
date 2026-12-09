// A fake app engine so the window can be tried in a browser (used by tests only).
(() => {
  const MB = 1048576, GB = 1073741824, now = Date.now();
  let seq = 10, settings = { theme: 'system', accent: '#2f80ed', baseDir: 'C:\\Users\\Bob\\Downloads\\Fetchly', sortFolders: true, maxActive: 3, connections: 8, speedLimitKB: 0, adaptive: true, autoResume: true, autoRetry: true, maxRetries: 6, clipboard: true, notifications: true, closeToTray: true, startWithWindows: false, bannerDismissed: false };
  let code = 'FTCH-47821-' + 'a1b2c3d4'.repeat(4);
  const cb = { update: [], removed: [], clip: [] };
  window.__calls = [];
  const mapFor = (frac, active) => Array.from({ length: 48 }, (_, i) => { const p = i / 48; return p < frac ? 1 : active && p >= 0.5 && p < 0.5 + frac * 0.3 ? 1 : 0; });
  const mk = (n, filename, host, category, size, frac, state, extra = {}) => ({ id: 'd' + n, url: `https://${host}/${filename}`, host, filename, dir: 'C:\\D', path: state === 'completed' ? 'C:\\D\\' + filename : null, size, received: Math.round(size * frac), state, error: null, speed: state === 'downloading' ? 8.4 * MB : 0, eta: state === 'downloading' ? 540 : null, category, createdAt: now - n * 1000, completedAt: state === 'completed' ? now - 300000 : null, verified: null, hasChecksum: false, resumable: true, connections: state === 'downloading' ? 8 : 0, targetConnections: 8, retries: 0, recycled: 0, priority: 0, avgSpeed: state === 'downloading' ? 7.9 * MB : 0, peakSpeed: state === 'downloading' ? 9.1 * MB : 0, remaining: size > 0 ? size - Math.round(size * frac) : null, speedHistory: state === 'downloading' ? Array.from({ length: 30 }, (_, i) => (5 + 3 * Math.sin(i / 3)) * MB) : [], map: mapFor(frac, state === 'downloading'), seq: n, ...extra });
  let items = [
    mk(5, 'album-2024.zip', 'files.music.example', 'Archives', 800 * MB, 0.61, 'paused'),
    mk(4, 'setup-tool.exe', 'cdn.vendor.example', 'Programs', 0, 0, 'failed', { error: 'The server answered HTTP 403', size: -1, received: 0 }),
    mk(3, 'report-2024.pdf', 'docs.example.org', 'Documents', 12 * MB, 1, 'completed', { verified: true }),
    mk(2, 'holiday-video.mp4', 'video.example.net', 'Videos', 1.4 * GB, 0, 'queued'),
    mk(1, 'ubuntu-24.04-desktop.iso', 'releases.ubuntu.com', 'Archives', 5.7 * GB, 0.38, 'downloading'),
  ];
  const emit = (arr) => cb.update.forEach((f) => f(arr.map((i) => ({ ...i }))));
  const find = (id) => items.find((i) => i.id === id);
  setInterval(() => {
    const act = items.filter((i) => i.state === 'downloading');
    act.forEach((i) => { i.received = Math.min(i.size, i.received + i.size * 0.004); i.remaining = i.size - i.received; i.map = mapFor(i.received / i.size, true); i.speedHistory = [...i.speedHistory.slice(-59), (6 + 2 * Math.random()) * MB]; });
    if (act.length) emit(act);
  }, 400);
  window.__emitClipboard = (u) => cb.clip.forEach((f) => f(u));
  window.api = {
    list: async () => items.map((i) => ({ ...i })).sort((a, b) => b.seq - a.seq),
    add: async ({ urls, dir, connections, startPaused, checksum }) => {
      window.__calls.push(['add', urls, dir, connections, startPaused, checksum]);
      const added = [], rejected = [];
      for (const u of urls) {
        if (!/^https?:/.test(u)) { rejected.push({ url: u, reason: 'This is not a valid link' }); continue; }
        const name = decodeURIComponent(u.split('/').pop().split('?')[0]) || 'download';
        const it = mk(++seq, name, new URL(u).hostname, 'Other', 50 * MB, 0, startPaused ? 'paused' : 'downloading', { createdAt: Date.now(), speed: startPaused ? 0 : 3 * MB });
        items.push(it); added.push(it.id); emit([it]);
      }
      return { added, rejected };
    },
    probe: async (u) => (u.includes('bad') ? { ok: false, error: 'The server answered HTTP 404' } : { ok: true, filename: decodeURIComponent(u.split('/').pop()) || 'download', size: 48 * MB, acceptRanges: true }),
    pause: async (ids) => { ids.forEach((id) => { const i = find(id); if (i && ['downloading', 'queued'].includes(i.state)) { i.state = 'paused'; i.speed = 0; i.eta = null; emit([i]); } }); window.__calls.push(['pause', ids]); return true; },
    resume: async (ids) => { ids.forEach((id) => { const i = find(id); if (i && i.state === 'paused') { i.state = 'downloading'; i.speed = 5 * MB; emit([i]); } }); return true; },
    retry: async (ids) => { ids.forEach((id) => { const i = find(id); if (i) { i.state = 'queued'; i.error = null; emit([i]); } }); return true; },
    remove: async (ids, del) => { window.__calls.push(['remove', ids, del]); items = items.filter((i) => !ids.includes(i.id)); cb.removed.forEach((f) => f(ids)); return true; },
    prioritize: async (ids) => { window.__calls.push(['prioritize', ids]); return true; },
    pauseAll: async () => { items.forEach((i) => { if (['downloading', 'queued'].includes(i.state)) { i.state = 'paused'; i.speed = 0; } }); emit(items); return true; },
    resumeAll: async () => { items.forEach((i) => { if (i.state === 'paused') { i.state = 'downloading'; i.speed = 5 * MB; } }); emit(items); return true; },
    clearCompleted: async () => { const ids = items.filter((i) => i.state === 'completed').map((i) => i.id); items = items.filter((i) => i.state !== 'completed'); cb.removed.forEach((f) => f(ids)); return ids.length; },
    open: async (id) => { window.__calls.push(['open', id]); return ''; }, show: async (id) => { window.__calls.push(['show', id]); return true; }, copyLink: async (id) => { window.__calls.push(['copy', id]); return true; },
    getSettings: async () => ({ ...settings }), setSettings: async (p) => { settings = { ...settings, ...p }; window.__calls.push(['settings', p]); return { ...settings }; },
    getPairing: async () => ({ code, port: 47821 }), regeneratePairing: async () => { code = 'FTCH-47821-' + 'f9e8d7c6'.repeat(4); return { code, port: 47821 }; },
    openExtensionFolder: async () => { window.__calls.push(['extFolder']); return ''; }, chooseFolder: async () => 'D:\\Chosen',
    onUpdate: (f) => { cb.update.push(f); }, onRemoved: (f) => { cb.removed.push(f); }, onClipboard: (f) => { cb.clip.push(f); }, onTheme: () => {},
  };
})();
