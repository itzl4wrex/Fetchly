'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Engine, coverage, parseChecksum } = require('../src/main/engine');
const names = require('../src/main/names');
const realHttp = require('../src/main/http');
const { startServer, closeAll, content, sha256, tmpDir, sleep, waitFor } = require('./helpers');

test.after(() => closeAll());                       // a failing test must never leave a server running

const MB = 1024 * 1024;
function make(dir, settings = {}, http = realHttp) {
  return new Engine({ http, stateFile: path.join(dir, 'state', 'downloads.json'), settings: { baseDir: path.join(dir, 'dl'), sortFolders: false, retryBaseMs: 10, ...settings } });
}
const state = (e, id) => e.get(id).state;
const finished = (e, id, ms = 20000) => waitFor(() => ['completed', 'failed'].includes(state(e, id)), ms);

test('multi-connection download is byte-for-byte correct and really uses several connections', async () => {
  const data = content(24 * MB, 1);
  const srv = await startServer({ '/big.bin': { data, etag: '"v1"', bps: 40 * MB } });   // throttled so the connections overlap
  const dir = tmpDir(); const e = make(dir, { connections: 8 });
  const snap = e.add({ url: srv.base + '/big.bin' });
  await finished(e, snap.id);
  const it = e.get(snap.id);
  assert.equal(it.state, 'completed', it.error);
  assert.equal(sha256(fs.readFileSync(it.path)), sha256(data));
  assert.ok(srv.stats['/big.bin'].maxConc >= 4, `max connections was ${srv.stats['/big.bin'].maxConc}`);
  assert.equal(fs.existsSync(it.path + '.fetchly'), false);
  assert.equal(e.snapshot(it).received, 24 * MB);
  e.stop(); srv.close();
});

test('a server without resume support still works (one stream) and survives a dropped connection', async () => {
  const data = content(3 * MB, 2);
  const srv = await startServer({ '/n.bin': { data, noRange: true, dropOnce: true } });
  const dir = tmpDir(); const e = make(dir);
  const s = e.add({ url: srv.base + '/n.bin' });
  await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error);
  assert.equal(sha256(fs.readFileSync(e.get(s.id).path)), sha256(data));
  assert.equal(srv.stats['/n.bin'].dropped, 1);                          // it really dropped once, and the retry started from the top
  e.stop(); srv.close();
});

test('unknown length (chunked) downloads work', async () => {
  const data = content(2 * MB, 3);
  const srv = await startServer({ '/c.bin': { data, noRange: true, noLength: true } });
  const dir = tmpDir(); const e = make(dir);
  const s = e.add({ url: srv.base + '/c.bin' });
  await finished(e, s.id);
  assert.equal(sha256(fs.readFileSync(e.get(s.id).path)), sha256(data));
  assert.equal(e.get(s.id).size, 2 * MB);
  e.stop(); srv.close();
});

test('pause, then resume: only the missing part is fetched again', async () => {
  const data = content(12 * MB, 4);
  const srv = await startServer({ '/p.bin': { data, bps: 6 * MB, etag: '"p1"' } });
  const dir = tmpDir(); const e = make(dir, { connections: 4 });
  const s = e.add({ url: srv.base + '/p.bin' });
  await waitFor(() => e.snapshot(e.get(s.id)).received > 2 * MB);
  e.pause(s.id);
  await waitFor(() => state(e, s.id) === 'paused');
  const had = e.snapshot(e.get(s.id)).received;
  assert.ok(had > 0 && had < 12 * MB);
  const servedBefore = srv.stats['/p.bin'].bytes;
  e.resume(s.id);
  await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error);
  assert.equal(sha256(fs.readFileSync(e.get(s.id).path)), sha256(data));
  const refetched = srv.stats['/p.bin'].bytes - servedBefore;
  assert.ok(refetched < 12 * MB - had + 1.5 * MB, `refetched ${refetched}, had ${had}`);    // not the whole file again
  e.stop(); srv.close();
});

test('restart of the whole app: unfinished downloads continue from the saved state', async () => {
  const data = content(10 * MB, 5);
  const srv = await startServer({ '/r.bin': { data, bps: 5 * MB, etag: '"r1"' } });
  const dir = tmpDir(); let e = make(dir, { connections: 3 });
  const s = e.add({ url: srv.base + '/r.bin' });
  await waitFor(() => e.snapshot(e.get(s.id)).received > 2 * MB);
  e.pause(s.id); await waitFor(() => state(e, s.id) === 'paused');
  await e.flush(); e.stop();
  const e2 = make(dir, { connections: 3 });                              // "the app was closed and opened again"
  await e2.load();
  assert.equal(e2.list().length, 1);
  assert.equal(e2.get(s.id).state, 'paused');
  assert.ok(e2.snapshot(e2.get(s.id)).received > 0);
  e2.resume(s.id);
  await finished(e2, s.id);
  assert.equal(sha256(fs.readFileSync(e2.get(s.id).path)), sha256(data));
  e2.stop(); srv.close();
});

test('a download that was running when the app died restarts by itself', async () => {
  const dir = tmpDir();
  const stateFile = path.join(dir, 'state', 'downloads.json'); fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, items: [{ id: 'x1', url: 'http://127.0.0.1:1/a.bin', state: 'downloading', seq: 3, ranges: [{ start: 0, end: 9, pos: 5 }] }] }));
  const e = make(dir, { maxActive: 0 });
  await e.load();
  assert.equal(e.get('x1').state, 'queued');
  e.stop();
});

test('if the file on the server changed while paused, the download starts over instead of mixing versions', async () => {
  const v1 = content(8 * MB, 6), v2 = content(8 * MB, 7);
  const srv = await startServer({ '/m.bin': { data: v1, bps: 6 * MB, etag: '"one"' } });
  const dir = tmpDir(); const e = make(dir, { connections: 4 });
  const s = e.add({ url: srv.base + '/m.bin' });
  await waitFor(() => e.snapshot(e.get(s.id)).received > 1.5 * MB);
  e.pause(s.id); await waitFor(() => state(e, s.id) === 'paused');
  srv.files['/m.bin'].data = v2; srv.files['/m.bin'].etag = '"two"'; srv.files['/m.bin'].bps = 0;
  e.resume(s.id); await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error);
  assert.equal(sha256(fs.readFileSync(e.get(s.id).path)), sha256(v2));
  e.stop(); srv.close();
});

test('busy servers (503) and temporary errors are retried; real errors (404) fail clearly', async () => {
  const data = content(3 * MB, 8);
  const srv = await startServer({ '/busy.bin': { data, failFirst: 3 }, '/gone.bin': { data, status: 404 } });
  const dir = tmpDir(); const e = make(dir);
  const a = e.add({ url: srv.base + '/busy.bin' }), b = e.add({ url: srv.base + '/gone.bin' });
  await finished(e, a.id); await finished(e, b.id);
  assert.equal(e.get(a.id).state, 'completed', e.get(a.id).error);
  assert.equal(sha256(fs.readFileSync(e.get(a.id).path)), sha256(data));
  assert.equal(e.get(b.id).state, 'failed'); assert.match(e.get(b.id).error, /404/);
  assert.equal(fs.existsSync(path.join(dir, 'dl')) ? fs.readdirSync(path.join(dir, 'dl')).filter((f) => f.startsWith('gone')).length : 0, 0);
  e.retry(b.id); assert.equal(state(e, b.id) === 'queued' || state(e, b.id) === 'probing', true);
  e.stop(); srv.close();
});

test('gives up after too many failures instead of retrying forever', async () => {
  const srv = await startServer({ '/f.bin': { data: content(2 * MB, 9), failFirst: 1000 } });
  const dir = tmpDir(); const e = make(dir, { maxRetries: 2 });
  const s = e.add({ url: srv.base + '/f.bin' });
  await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'failed');
  e.stop(); srv.close();
});

test('speed limit really limits', async () => {
  const data = content(3 * MB, 10);
  const srv = await startServer({ '/s.bin': { data } });
  const dir = tmpDir(); const e = make(dir, { speedLimit: 1 * MB, connections: 4 });
  const t0 = Date.now();
  const s = e.add({ url: srv.base + '/s.bin' });
  await finished(e, s.id, 30000);
  const secs = (Date.now() - t0) / 1000;
  assert.equal(e.get(s.id).state, 'completed');
  assert.ok(secs >= 1.8, `finished in ${secs}s, limit not applied`);        // 3 MB at 1 MB/s, minus the one-second burst
  e.stop(); srv.close();
});

test('queue: never more downloads at once than allowed, and the rest start by themselves', async () => {
  const srv = await startServer({}); const files = {};
  for (let i = 0; i < 5; i++) srv.files[`/q${i}.bin`] = { data: content(2 * MB, 20 + i), bps: 3 * MB };
  const dir = tmpDir(); const e = make(dir, { maxActive: 2 });
  let peak = 0;
  const ids = [0, 1, 2, 3, 4].map((i) => e.add({ url: `${srv.base}/q${i}.bin` }).id);
  const timer = setInterval(() => { peak = Math.max(peak, e.runs.size); }, 10);
  await waitFor(() => ids.every((id) => state(e, id) === 'completed'), 30000);
  clearInterval(timer);
  assert.ok(peak <= 2, `peak was ${peak}`); assert.ok(peak >= 2);
  void files; e.stop(); srv.close();
});

test('remove deletes the unfinished file; removing a finished one can delete it too', async () => {
  const data = content(6 * MB, 30);
  const srv = await startServer({ '/d.bin': { data, bps: 3 * MB }, '/e.bin': { data: content(MB, 31) } });
  const dir = tmpDir(); const e = make(dir);
  const a = e.add({ url: srv.base + '/d.bin' });
  await waitFor(() => e.snapshot(e.get(a.id)).received > 0.5 * MB);
  const tmp = e.get(a.id).tmpPath; assert.ok(fs.existsSync(tmp));
  await e.remove(a.id); assert.equal(fs.existsSync(tmp), false); assert.equal(e.list().length, 0);
  const b = e.add({ url: srv.base + '/e.bin' }); await finished(e, b.id);
  const p = e.get(b.id).path; assert.ok(fs.existsSync(p));
  await e.remove(b.id); assert.ok(fs.existsSync(p));                         // list entry only
  const c = e.add({ url: srv.base + '/e.bin' }); await finished(e, c.id);
  const p2 = e.get(c.id).path; assert.notEqual(p2, p);                       // unique name: "e (1).bin"
  await e.remove(c.id, { deleteFile: true }); assert.equal(fs.existsSync(p2), false);
  e.stop(); srv.close();
});

test('file names: Content-Disposition, URL, unsafe names, clashes, folders by type', async () => {
  const srv = await startServer({
    '/get': { data: content(1000, 40), cd: 'attachment; filename="report 2024.pdf"' },
    '/u': { data: content(1000, 41), cd: "attachment; filename*=UTF-8''na%C3%AFve%20caf%C3%A9.txt" },
    '/evil': { data: content(1000, 42), cd: 'attachment; filename="..\\..\\Windows\\evil.exe"' },
    '/movie.mp4': { data: content(1000, 43) },
  });
  const dir = tmpDir(); const e = make(dir, { sortFolders: true });
  const ids = ['/get', '/u', '/evil', '/movie.mp4'].map((p) => e.add({ url: srv.base + p }).id);
  for (const id of ids) await finished(e, id);
  const rel = ids.map((id) => path.relative(path.join(dir, 'dl'), e.get(id).path).replace(/\\/g, '/'));
  assert.deepEqual(rel, ['Documents/report 2024.pdf', 'Documents/naïve café.txt', 'Programs/evil.exe', 'Videos/movie.mp4']);
  assert.ok(!rel[2].includes('..') && !rel[2].includes('/..'), rel[2]);
  assert.ok(path.resolve(e.get(ids[2]).path).startsWith(path.resolve(dir, 'dl')));
  const again = e.add({ url: srv.base + '/movie.mp4' }); await finished(e, again.id);
  assert.equal(path.basename(e.get(again.id).path), 'movie (1).mp4');
  e.stop(); srv.close();
});

test('sends the browser cookie, referrer and user agent; follows redirects', async () => {
  const data = content(1000, 50);
  const srv = await startServer({ '/real.bin': { data }, '/redirect': { to: '' } });
  srv.files['/redirect'].to = srv.base + '/real.bin';
  const dir = tmpDir(); const e = make(dir);
  const s = e.add({ url: srv.base + '/redirect', cookies: 'session=abc123', referrer: 'https://site.example/page', userAgent: 'TestBrowser/9' });
  await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error);
  const h = srv.stats['/real.bin'].headers.at(-1);
  assert.equal(h.cookie, 'session=abc123'); assert.equal(h.referer, 'https://site.example/page'); assert.equal(h['user-agent'], 'TestBrowser/9');
  assert.equal(e.get(s.id).filename, 'real.bin');
  e.stop(); srv.close();
});

test('checksum: a damaged file is never kept or called finished', async () => {
  const data = content(500000, 60);
  const srv = await startServer({ '/c.bin': { data } });
  const dir = tmpDir(); const e = make(dir);
  const ok = e.add({ url: srv.base + '/c.bin', checksum: 'SHA256:' + sha256(data).toUpperCase() });
  await finished(e, ok.id);
  assert.equal(e.get(ok.id).state, 'completed'); assert.equal(e.get(ok.id).verified, true);
  const bad = e.add({ url: srv.base + '/c.bin', checksum: 'a'.repeat(64) });
  await finished(e, bad.id);
  assert.equal(e.get(bad.id).state, 'failed'); assert.match(e.get(bad.id).error, /checksum/i);
  const left = fs.readdirSync(path.join(dir, 'dl')).filter((f) => f.startsWith('c'));
  assert.deepEqual(left, ['c.bin']);                                          // only the good one exists: no damaged copy, no leftovers
  assert.throws(() => e.add({ url: srv.base + '/c.bin', checksum: 'not-a-hash' }), /not recognised/);
  assert.deepEqual(parseChecksum('d41d8cd98f00b204e9800998ecf8427e'), { algo: 'md5', hex: 'd41d8cd98f00b204e9800998ecf8427e' });
  e.stop(); srv.close();
});

test('bad links are refused; empty files work; probing reports name and size', async () => {
  const srv = await startServer({ '/empty.bin': { data: Buffer.alloc(0) }, '/info.bin': { data: content(5000, 70), cd: 'attachment; filename="x.zip"' } });
  const dir = tmpDir(); const e = make(dir);
  for (const bad of ['', 'not a url', 'file:///C:/Windows/notepad.exe', 'javascript:alert(1)', 'ftp://x/y']) assert.throws(() => e.add({ url: bad }), /link|http/i);
  const z = e.add({ url: srv.base + '/empty.bin' }); await finished(e, z.id);
  assert.equal(e.get(z.id).state, 'completed'); assert.equal(fs.statSync(e.get(z.id).path).size, 0);
  const info = await e.probeInfo(srv.base + '/info.bin');
  assert.deepEqual([info.ok, info.filename, info.size, info.acceptRanges], [true, 'x.zip', 5000, true]);
  assert.equal((await e.probeInfo('http://127.0.0.1:1/none')).ok, false);
  e.stop(); srv.close();
});

test('progress picture and update events', async () => {
  assert.deepEqual(coverage([{ start: 0, end: 49, pos: 50 }, { start: 50, end: 99, pos: 75 }], 100, 4), [1, 1, 1, 0]);
  assert.deepEqual(coverage([{ start: 0, end: 99, pos: 62 }], 100, 4).map((x) => Math.round(x * 100) / 100), [1, 1, 0.48, 0]);
  const srv = await startServer({ '/ev.bin': { data: content(4 * MB, 80), bps: 1 * MB } });
  const dir = tmpDir(); const e = make(dir, { connections: 2 });
  const seen = []; e.on('update', (arr) => arr.forEach((s) => seen.push(s)));
  const s = e.add({ url: srv.base + '/ev.bin' }); await finished(e, s.id); await sleep(300);
  const states = [...new Set(seen.map((x) => x.state))];
  assert.ok(states.includes('downloading') && states.includes('completed'), states.join());
  assert.ok(seen.some((x) => x.speed > 0), 'a speed was reported');
  assert.equal(seen.at(-1).map.length, 48);
  e.stop(); srv.close();
});
