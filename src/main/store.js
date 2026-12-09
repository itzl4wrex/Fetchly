'use strict';
// App settings (and the secret the browser extension uses), saved safely.
const crypto = require('crypto');
const path = require('path');

const DEFAULTS = {
  baseDir: '', sortFolders: true, maxActive: 3, connections: 8, speedLimitKB: 0,
  clipboard: true, notifications: true, closeToTray: true, startWithWindows: false,
  adaptive: true, autoResume: true, autoRetry: true, maxRetries: 6,
  theme: 'system', accent: '#2f80ed', port: 47821, token: '', bannerDismissed: false,
};

const newToken = () => crypto.randomBytes(16).toString('hex');
const pairingCode = (port, token) => `FTCH-${port}-${token}`;

function createStore(dir, fs, defaults = {}) {
  const file = path.join(dir, 'settings.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const write = (data) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(file + '.tmp', file);
  };
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  return {
    get() {
      const s = { ...DEFAULTS, ...defaults, ...read() };
      if (!/^[0-9a-f]{32}$/.test(s.token)) { s.token = newToken(); write(s); }
      return s;
    },
    set(p = {}) {
      const s = this.get();
      if (typeof p.baseDir === 'string' && p.baseDir.length < 260) s.baseDir = p.baseDir;
      for (const k of ['sortFolders', 'clipboard', 'notifications', 'closeToTray', 'startWithWindows', 'bannerDismissed', 'adaptive', 'autoResume', 'autoRetry']) if (typeof p[k] === 'boolean') s[k] = p[k];
      if (int(p.maxActive, 1, 10)) s.maxActive = p.maxActive;
      if (int(p.connections, 1, 16)) s.connections = p.connections;
      if (int(p.maxRetries, 0, 10)) s.maxRetries = p.maxRetries;
      if (int(p.speedLimitKB, 0, 10000000)) s.speedLimitKB = p.speedLimitKB;
      if (['system', 'light', 'dark'].includes(p.theme)) s.theme = p.theme;
      if (typeof p.accent === 'string' && /^#[0-9a-f]{6}$/i.test(p.accent)) s.accent = p.accent;
      write(s);
      return s;
    },
    regenerateToken() { const s = this.get(); s.token = newToken(); write(s); return s; },
    setPort(port) { const s = this.get(); s.port = port; write(s); return s; },
  };
}

module.exports = { createStore, pairingCode, DEFAULTS };
