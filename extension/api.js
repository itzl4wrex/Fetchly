// Talking to the Fetchly app (shared by the background script, the popup and the settings page).
import { DEFAULTS, parsePairing } from './lib.js';

export const getCfg = async () => ({ ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) });

export async function call(cfg, path, init = {}) {
  const p = parsePairing(cfg.pairing);
  if (!p) return { ok: false, reason: 'unpaired' };
  try {
    const res = await fetch(`http://127.0.0.1:${p.port}${path}`, {
      ...init, headers: { 'X-Fetchly-Token': p.token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2500),
    });
    return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
  } catch { return { ok: false, reason: 'offline' }; }
}

/** 'unpaired' | 'offline' | 'badcode' | 'connected' */
export async function status(cfg) {
  if (!parsePairing(cfg.pairing)) return 'unpaired';
  const r = await call(cfg, '/api/ping');
  if (!r.ok) return 'offline';
  return r.json && r.json.paired ? 'connected' : 'badcode';
}
