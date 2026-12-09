'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createApiServer } = require('../src/main/server');

const EXT = path.join(__dirname, '..', 'extension');
const TOKEN = 'c'.repeat(32);
const lib = () => import('../extension/lib.js');

test('pairing code is read strictly', async () => {
  const { parsePairing } = await lib();
  assert.deepEqual(parsePairing('FTCH-47821-' + TOKEN), { port: 47821, token: TOKEN });
  assert.deepEqual(parsePairing('  ftch-1024-' + TOKEN.toUpperCase() + '  '), { port: 1024, token: TOKEN });
  for (const bad of ['', null, 'FTCH-80-' + TOKEN, 'FTCH-70000-' + TOKEN, 'FTCH-47821-short', 'XXXX-47821-' + TOKEN, 'FTCH-47821-' + TOKEN + 'ff', 'http://x']) assert.equal(parsePairing(bad), null, String(bad));
});

test('which downloads are caught', async () => {
  const { shouldIntercept, DEFAULTS } = await lib();
  const cfg = { ...DEFAULTS, pairing: 'FTCH-47821-' + TOKEN };
  const item = { url: 'https://cdn.example.com/a/setup.exe', filename: 'C:\\Users\\Bob\\Downloads\\setup.exe', fileSize: 5e6 };
  assert.equal(shouldIntercept(item, cfg).ok, true);
  const no = (it, c, why) => { const r = shouldIntercept(it, c); assert.equal(r.ok, false); assert.equal(r.reason, why); };
  no(item, { ...cfg, enabled: false }, 'off'); no(item, { ...cfg, pairing: '' }, 'not paired');
  for (const u of ['blob:https://x/1', 'data:text/plain,hi', 'file:///C:/a.zip', 'ftp://x/y.zip', '']) no({ ...item, url: u }, cfg, 'not a web link');
  no({ ...item, byExtensionId: 'abc' }, cfg, 'started by an extension');
  assert.equal(shouldIntercept({ ...item, url: 'https://old.example/a', finalUrl: 'https://cdn.example.com/x.zip' }, cfg).ok, true);       // the final address after redirects is what counts
  no(item, { ...cfg, skipDomains: 'example.com' }, 'skipped site'); no({ ...item, url: 'https://sub.bank.example/a.zip' }, { ...cfg, skipDomains: 'other.test, bank.example' }, 'skipped site');
  assert.equal(shouldIntercept({ ...item, url: 'https://notbank.example/a.zip' }, { ...cfg, skipDomains: 'bank.example' }).ok, true);       // not just a text match
  assert.equal(shouldIntercept(item, { ...cfg, onlyTypes: '.EXE, zip' }).ok, true); no(item, { ...cfg, onlyTypes: 'mp4 mkv' }, 'other file type');
  assert.equal(shouldIntercept({ ...item, filename: '', url: 'https://x.test/files/movie.mkv?sig=1' }, { ...cfg, onlyTypes: 'mkv' }).ok, true);   // type taken from the address when the browser has no name yet
  no({ ...item, fileSize: 500000 }, { ...cfg, minSizeMB: 1 }, 'small file'); assert.equal(shouldIntercept({ ...item, fileSize: -1 }, { ...cfg, minSizeMB: 1 }).ok, true);   // unknown size is caught
});

test('what is sent to the app', async () => {
  const { buildPayload, cookieHeader, extOf } = await lib();
  assert.equal(cookieHeader([{ name: 'a', value: '1' }, { name: 'b', value: '2' }, null, { value: 'x' }]), 'a=1; b=2');
  assert.equal(cookieHeader([{ name: 'big', value: 'x'.repeat(16000) }]), '');
  assert.deepEqual(buildPayload({ url: 'https://a.test/x', finalUrl: 'https://cdn.test/x.zip', filename: 'C:\\Users\\Bob\\Downloads\\x.zip', referrer: 'https://a.test/page', fileSize: 99 }, { cookies: 'k=v', userAgent: 'UA' }),
    { url: 'https://cdn.test/x.zip', filename: 'x.zip', referrer: 'https://a.test/page', userAgent: 'UA', cookies: 'k=v', size: 99 });
  assert.equal(buildPayload({ url: 'https://a.test/x', fileSize: -1 }).size, null);
  assert.deepEqual(['a.tar.gz', 'https://x.test/p/Movie.MKV?x=1', 'noext', 'dir.d/file'].map(extOf), ['gz', 'mkv', '', '']);
});

test('the extension package is complete and asks for nothing unexpected', () => {
  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  assert.equal(m.manifest_version, 3);
  assert.deepEqual([...m.permissions].sort(), ['contextMenus', 'cookies', 'downloads', 'storage']);
  assert.deepEqual(m.host_permissions, ['<all_urls>']);
  const files = [m.background.service_worker, m.action.default_popup, m.options_ui.page, ...Object.values(m.icons), ...Object.values(m.action.default_icon), 'lib.js', 'api.js', 'popup.js', 'options.js', 'styles.css'];
  for (const f of files) assert.ok(fs.existsSync(path.join(EXT, f)), `missing ${f}`);
  assert.equal(m.background.type, 'module');
  for (const f of ['popup.html', 'options.html']) assert.ok(!/<script(?![^>]*\bsrc=)/i.test(fs.readFileSync(path.join(EXT, f), 'utf8')), `${f} must not contain inline scripts`);
  for (const f of fs.readdirSync(EXT).filter((x) => x.endsWith('.js'))) assert.ok(!/eval\(|new Function|https?:\/\/(?!127\.0\.0\.1)[a-z]/i.test(fs.readFileSync(path.join(EXT, f), 'utf8').replace(/\/\/.*$/gm, '')), `${f}: no remote code`);
});

// ---- the real background script, with a pretend browser, talking to the real local API
const calls = [], listeners = {};
let cfgStore = {}, cookieStore = [];
globalThis.chrome = {
  storage: { local: { get: async (d) => ({ ...d, ...cfgStore }), set: async () => {} } },
  downloads: { onCreated: { addListener: (fn) => { listeners.created = fn; } }, cancel: async (id) => calls.push(['cancel', id]), erase: async (q) => calls.push(['erase', q.id]) },
  cookies: { getAll: async () => cookieStore },
  action: { setBadgeText: ({ text }) => calls.push(['badge', text]) },
  runtime: { onInstalled: { addListener() {} } },
  contextMenus: { create() {}, onClicked: { addListener: (fn) => { listeners.menu = fn; } } },
};

async function app(over = {}) {
  const got = [];
  const api = createApiServer({ getToken: () => TOKEN, onAdd: (d) => { if (over.refuse) throw new Error('no'); got.push(d); return { id: 'x' + got.length }; } });
  const port = await api.listen(0);
  cfgStore = { pairing: `FTCH-${port}-${over.token || TOKEN}`, ...over.cfg };
  calls.length = 0;
  await import('../extension/background.js');
  return { got, api, port };
}
const item = (o = {}) => ({ id: 7, url: 'https://cdn.example.com/f.zip', finalUrl: 'https://cdn.example.com/f.zip', filename: 'C:\\Users\\Bob\\Downloads\\f.zip', referrer: 'https://site.example/page', fileSize: 3e6, ...o });
const settle = () => new Promise((r) => setTimeout(r, 80));

test('browser download: handed over, then the browser copy is cancelled', async () => {
  cookieStore = [{ name: 'sid', value: 'abc' }, { name: 'theme', value: 'dark' }];
  const a = await app();
  await listeners.created(item());
  assert.deepEqual(a.got[0], { url: 'https://cdn.example.com/f.zip', filename: 'f.zip', referrer: 'https://site.example/page', cookies: 'sid=abc; theme=dark', userAgent: a.got[0].userAgent, size: 3000000, startPaused: false });
  assert.ok(a.got[0].userAgent.length > 3);
  assert.deepEqual(calls.filter((c) => c[0] !== 'badge'), [['cancel', 7], ['erase', 7]]);
  a.api.close();
});

test('if the app is closed, refuses, or the code is wrong, the browser keeps its download', async () => {
  let a = await app(); a.api.close(); await settle();
  await listeners.created(item()); assert.deepEqual(calls, [['badge', '!']]);                         // app not running
  a = await app({ token: 'd'.repeat(32) }); await listeners.created(item()); assert.deepEqual(calls, [['badge', '!']]); a.api.close();   // wrong code
  a = await app({ refuse: true }); await listeners.created(item()); assert.deepEqual(calls, [['badge', '!']]); a.api.close();           // app said no
});

test('downloads that should not be caught are left alone, and cookies can be switched off', async () => {
  cookieStore = [{ name: 'sid', value: 'abc' }];
  const a = await app({ cfg: { skipDomains: 'example.com' } });
  await listeners.created(item()); await listeners.created(item({ url: 'blob:https://x/1', finalUrl: undefined }));
  assert.equal(a.got.length, 0); assert.deepEqual(calls, []);
  cfgStore = { ...cfgStore, skipDomains: '', sendCookies: false };
  await listeners.created(item()); assert.equal(a.got[0].cookies, '');
  cfgStore = { ...cfgStore, enabled: false }; calls.length = 0;
  await listeners.created(item()); assert.equal(a.got.length, 1); assert.deepEqual(calls, []);
  a.api.close();
});

test('right-click "Download with Fetchly" sends the link with the page as referrer', async () => {
  cookieStore = [{ name: 'k', value: 'v' }];
  const a = await app();
  await listeners.menu({ linkUrl: 'https://files.example/a.iso', pageUrl: 'https://files.example/list' });
  assert.equal(a.got[0].url, 'https://files.example/a.iso'); assert.equal(a.got[0].referrer, 'https://files.example/list'); assert.equal(a.got[0].cookies, 'k=v');
  assert.deepEqual(calls.at(-1), ['badge', '✓']);
  await listeners.menu({ srcUrl: 'javascript:alert(1)' }); await listeners.menu({}); assert.equal(a.got.length, 1);
  a.api.close();
});
