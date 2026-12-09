import { shouldIntercept, buildPayload, cookieHeader } from './lib.js';
import { getCfg, call } from './api.js';

const flag = (text, ms = 0) => { chrome.action.setBadgeText({ text }); if (ms) setTimeout(() => chrome.action.setBadgeText({ text: '' }), ms); };

async function send(cfg, payload) {
  const r = await call(cfg, '/api/add', { method: 'POST', body: JSON.stringify(payload) });
  return r.ok;
}

async function cookiesFor(cfg, url) {
  if (!cfg.sendCookies) return '';
  try { return cookieHeader(await chrome.cookies.getAll({ url })); } catch { return ''; }
}

// A download started in the browser: hand it to the app, and only then cancel the browser's own copy.
// If the app is closed or refuses, the browser simply carries on, so nothing is ever lost.
chrome.downloads.onCreated.addListener(async (item) => {
  const cfg = await getCfg();
  if (!shouldIntercept(item, cfg).ok) return;
  const url = item.finalUrl || item.url;
  const payload = buildPayload(item, { cookies: await cookiesFor(cfg, url), userAgent: navigator.userAgent });
  if (await send(cfg, payload)) {
    try { await chrome.downloads.cancel(item.id); } catch { /* already finished */ }
    try { await chrome.downloads.erase({ id: item.id }); } catch { /* ignore */ }
    flag('');
  } else {
    flag('!');
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'fetchly', title: 'Download with Fetchly', contexts: ['link', 'video', 'audio', 'image'] });
});

chrome.contextMenus.onClicked.addListener(async (info) => {
  const cfg = await getCfg();
  const url = info.linkUrl || info.srcUrl;
  if (!url || !/^https?:\/\//i.test(url)) return;
  const ok = await send(cfg, buildPayload({ url }, { cookies: await cookiesFor(cfg, url), userAgent: navigator.userAgent, referrer: info.pageUrl || '' }));
  flag(ok ? '✓' : '!', 2500);
});
