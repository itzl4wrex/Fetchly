// Pure helpers (no browser calls), so they can be tested.
export const DEFAULTS = { enabled: true, pairing: '', sendCookies: true, minSizeMB: 0, onlyTypes: '', skipDomains: '' };

export function parsePairing(code) {
  const m = /^FTCH-(\d{2,5})-([0-9a-f]{32})$/i.exec(String(code || '').trim());
  if (!m) return null;
  const port = Number(m[1]);
  return port >= 1024 && port <= 65535 ? { port, token: m[2].toLowerCase() } : null;
}

const words = (s) => String(s || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
const leaf = (p) => String(p || '').split(/[\\/]/).pop();

export function extOf(nameOrUrl) {
  let s = String(nameOrUrl || '');
  try { if (/^https?:\/\//i.test(s)) s = new URL(s).pathname; } catch { /* keep as is */ }
  const m = /\.([a-z0-9]{1,8})$/i.exec(leaf(s));
  return m ? m[1].toLowerCase() : '';
}

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };

/** Should this browser download be handed to Fetchly? */
export function shouldIntercept(item, cfg) {
  if (!cfg.enabled) return { ok: false, reason: 'off' };
  if (!parsePairing(cfg.pairing)) return { ok: false, reason: 'not paired' };
  const url = item.finalUrl || item.url || '';
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: 'not a web link' };       // blob:, data:, file: cannot be fetched by another program
  if (item.byExtensionId) return { ok: false, reason: 'started by an extension' };
  const host = hostOf(url);
  if (words(cfg.skipDomains).some((d) => host === d || host.endsWith('.' + d))) return { ok: false, reason: 'skipped site' };
  const types = words(cfg.onlyTypes).map((t) => t.replace(/^\./, ''));
  if (types.length && !types.includes(extOf(item.filename) || extOf(url))) return { ok: false, reason: 'other file type' };
  const min = (Number(cfg.minSizeMB) || 0) * 1048576;
  if (min > 0 && item.fileSize > 0 && item.fileSize < min) return { ok: false, reason: 'small file' };
  return { ok: true };
}

export function cookieHeader(cookies) {
  const h = (cookies || []).filter((c) => c && c.name).map((c) => `${c.name}=${c.value}`).join('; ');
  return h.length > 15000 ? '' : h;                                                    // too big to be useful: the app would refuse it
}

export function buildPayload(item, { cookies = '', userAgent = '', referrer = '' } = {}) {
  return {
    url: item.finalUrl || item.url, filename: leaf(item.filename), referrer: item.referrer || referrer || '',
    userAgent, cookies, size: item.fileSize > 0 ? item.fileSize : null,
  };
}
