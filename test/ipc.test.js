'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { register } = require('../src/main/ipc');

function setup(settingsOver = {}) {
  const handlers = {}, sent = [], calls = { notify: [], opened: [], shown: [], copied: [], configured: [], system: [], removed: [] }, settings = { notifications: true, clipboard: true, maxActive: 3, connections: 8, speedLimitKB: 0, baseDir: 'C:\\D', sortFolders: true, theme: 'system', adaptive: true, autoResume: true, autoRetry: true, maxRetries: 6, ...settingsOver };
  const engine = Object.assign(new EventEmitter(), {
    items: new Map(), added: [], paused: [], resumed: [],
    configure(c) { calls.configured.push(c); },
    list() { return [...this.items.values()]; }, get(id) { return this.items.get(id) || null; },
    add(o) { if (!/^https?:/.test(o.url)) throw new Error('This is not a valid link'); const it = { id: 'd' + (this.items.size + 1), state: 'queued', url: o.url, filename: 'f', path: null, dir: 'C:\\D' }; this.items.set(it.id, it); this.added.push(o); return it; },
    pause(i) { this.paused.push(i); }, prioritize(i) { (this.top ||= []).push(i); }, resume(i) { this.resumed.push(i); }, retry(i) { this.resumed.push(i); }, pauseAll() { calls.pauseAll = true; }, resumeAll() { calls.resumeAll = true; },
    async remove(i, o) { calls.removed.push([i, o]); return true; }, async clearCompleted() { return 2; }, async probeInfo(u) { return { ok: true, filename: 'x.zip', size: 5, url: u }; },
  });
  const win = { isDestroyed: () => false, webContents: { send: (c, d) => sent.push([c, d]) } };
  const nativeTheme = { themeSource: 'system' };
  let clip = '';
  const deps = {
    ipcMain: { handle: (ch, fn) => { handlers[ch] = (...a) => fn({}, ...a); } },
    shell: { openPath: async (p) => { calls.opened.push(p); return ''; }, showItemInFolder: (p) => calls.shown.push(p) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['C:\\Chosen'] }) },
    nativeTheme, clipboard: { writeText: (t) => calls.copied.push(t), readText: () => clip },
    engine, store: { get: () => settings, set: (p) => Object.assign(settings, p) },
    pairing: { get: () => ({ code: 'FTCH-1-x', port: 1 }), regenerate: () => ({ code: 'FTCH-1-y', port: 1 }) },
    extensionDir: 'C:\\app\\extension', notify: (t, b, cb) => calls.notify.push([t, b, cb]), getWindow: () => win, applySystem: (s) => calls.system.push(s.startWithWindows),
  };
  const ctl = register(deps);
  return { h: handlers, engine, sent, calls, settings, nativeTheme, ctl, setClip: (t) => { clip = t; } };
}

test('adding links: bad ones are reported, good ones are added, checksum only for one link', async () => {
  const t = setup();
  const r = await t.h['dl:add']({ urls: [' https://a.test/x.zip ', 'not a link', '', 'ftp://b/c', 'https://c.test/y.iso'], dir: 'D:\\Dest', connections: 4, startPaused: true });
  assert.equal(r.added.length, 2); assert.deepEqual(r.rejected.map((x) => x.url), ['not a link', 'ftp://b/c']);
  assert.deepEqual([t.engine.added[0].url, t.engine.added[0].dir, t.engine.added[0].connections, t.engine.added[0].startPaused, t.engine.added[0].checksum], ['https://a.test/x.zip', 'D:\\Dest', 4, true, '']);
  await t.h['dl:add']({ urls: ['https://one.test/a.bin'], checksum: 'abc' }); assert.equal(t.engine.added.at(-1).checksum, 'abc');
  const many = await t.h['dl:add']({ urls: Array.from({ length: 500 }, (_, i) => `https://m.test/${i}.zip`) }); assert.equal(many.added.length, 200);
  assert.deepEqual(await t.h['dl:add']({ urls: 'https://x.test/a.zip' }), { added: [], rejected: [] });           // wrong shape is ignored
  assert.deepEqual(await t.h['dl:add'](), { added: [], rejected: [] });
});

test('controls only act on real ids; deleting the file needs an explicit yes', async () => {
  const t = setup();
  await t.h['dl:pause'](['a', 5, null, 'b']); assert.deepEqual(t.engine.paused, ['a', 'b']);
  await t.h['dl:pause']('not-a-list'); assert.deepEqual(t.engine.paused, ['a', 'b']);
  await t.h['dl:remove'](['a'], 'yes'); await t.h['dl:remove'](['b'], true);
  assert.deepEqual(t.calls.removed, [['a', { deleteFile: false }], ['b', { deleteFile: true }]]);
  await t.h['dl:pauseAll'](); await t.h['dl:resumeAll'](); assert.ok(t.calls.pauseAll && t.calls.resumeAll);
  assert.equal(await t.h['dl:clearCompleted'](), 2);
  assert.deepEqual((await t.h['dl:probe']('https://x.test/a.zip')).filename, 'x.zip');
});

test('open / show / copy use the engine\'s own paths, never a path from the window', async () => {
  const t = setup();
  t.engine.items.set('c1', { id: 'c1', state: 'completed', path: 'C:\\D\\done.zip', dir: 'C:\\D', url: 'https://a.test/done.zip' });
  t.engine.items.set('p1', { id: 'p1', state: 'downloading', path: null, dir: 'C:\\D\\Videos', url: 'https://a.test/p.mp4' });
  await t.h['dl:open']('c1'); assert.deepEqual(t.calls.opened, ['C:\\D\\done.zip']);
  assert.match(await t.h['dl:open']('p1'), /not available/); assert.match(await t.h['dl:open']('C:\\Windows\\notepad.exe'), /not available/);
  await t.h['dl:show']('c1'); assert.deepEqual(t.calls.shown, ['C:\\D\\done.zip']);
  await t.h['dl:show']('p1'); assert.equal(t.calls.opened.at(-1), 'C:\\D\\Videos');
  assert.equal(await t.h['dl:show']('nope'), false);
  await t.h['dl:copyLink']('p1'); assert.deepEqual(t.calls.copied, ['https://a.test/p.mp4']);
});

test('settings reach the engine, the theme and the system; the extension code can be renewed', async () => {
  const t = setup();
  assert.deepEqual(t.calls.configured[0], { maxActive: 3, connections: 8, speedLimit: 0, baseDir: 'C:\\D', sortFolders: true, adaptive: true, resumeOnStart: true, autoRetry: true, maxRetries: 6 });
  await t.h['dl:prioritize'](['a', 7, 'b']); assert.deepEqual(t.engine.top, ['a', 'b']);
  await t.h['settings:set']({ adaptive: false, autoResume: false, autoRetry: false, maxRetries: 2 });
  assert.deepEqual([t.calls.configured.at(-1).adaptive, t.calls.configured.at(-1).resumeOnStart, t.calls.configured.at(-1).autoRetry, t.calls.configured.at(-1).maxRetries], [false, false, false, 2]);
  await t.h['settings:set']({ speedLimitKB: 512, maxActive: 2, theme: 'dark', startWithWindows: true });
  assert.deepEqual([t.calls.configured.at(-1).speedLimit, t.calls.configured.at(-1).maxActive, t.nativeTheme.themeSource, t.calls.system.at(-1)], [512 * 1024, 2, 'dark', true]);
  assert.equal((await t.h['pair:get']()).code, 'FTCH-1-x'); assert.equal((await t.h['pair:regenerate']()).code, 'FTCH-1-y');
  await t.h['ext:openFolder'](); assert.equal(t.calls.opened.at(-1), 'C:\\app\\extension');
  assert.equal(await t.h['dialog:folder'](), 'C:\\Chosen');
});

test('notifications fire once, only when something finishes while the app watches', async () => {
  const t = setup();
  t.engine.items.set('a', { id: 'a', state: 'downloading', filename: 'big.iso', path: 'C:\\D\\big.iso' });
  await t.h['dl:list']();
  t.engine.emit('update', [{ id: 'a', state: 'downloading', filename: 'big.iso' }]); assert.equal(t.calls.notify.length, 0);
  t.engine.emit('update', [{ id: 'a', state: 'completed', filename: 'big.iso' }]); assert.equal(t.calls.notify.length, 1);
  assert.deepEqual(t.calls.notify[0].slice(0, 2), ['Download finished', 'big.iso']);
  t.engine.emit('update', [{ id: 'a', state: 'completed', filename: 'big.iso' }]); assert.equal(t.calls.notify.length, 1);   // not again
  t.calls.notify[0][2](); assert.deepEqual(t.calls.shown, ['C:\\D\\big.iso']);                                              // clicking shows the file
  t.engine.emit('update', [{ id: 'z', state: 'completed', filename: 'old.zip' }]); assert.equal(t.calls.notify.length, 1);     // already finished before: no noise
  t.settings.notifications = false;
  t.engine.emit('update', [{ id: 'b', state: 'downloading' }]); t.engine.emit('update', [{ id: 'b', state: 'completed', filename: 'q' }]); assert.equal(t.calls.notify.length, 1);
  assert.equal(t.sent.filter(([c]) => c === 'dl:update').length, 6);
  t.engine.emit('removed', ['a']); assert.deepEqual(t.sent.at(-1), ['dl:removed', ['a']]);
});

test('clipboard: only links that look like files, each only once, and only if switched on', async () => {
  const t = setup();
  const urls = () => t.sent.filter(([c]) => c === 'clipboard:url').map(([, u]) => u);
  t.setClip('https://example.com/news'); t.ctl.checkClipboard(); assert.deepEqual(urls(), []);
  t.setClip('https://cdn.example/setup.exe'); t.ctl.checkClipboard(); t.ctl.checkClipboard(); assert.deepEqual(urls(), ['https://cdn.example/setup.exe']);
  t.setClip('https://cdn.example/other.zip'); t.ctl.checkClipboard(); assert.equal(urls().length, 2);
  t.settings.clipboard = false; t.setClip('https://cdn.example/third.zip'); t.ctl.checkClipboard(); assert.equal(urls().length, 2);
});
