'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Engine } = require('../src/main/engine');
const realHttp = require('../src/main/http');
const { startServer, closeAll, content, sha256, tmpDir, sleep, waitFor } = require('./helpers');

test.after(() => closeAll());
const MB = 1024 * 1024;
const make = (dir, settings = {}, fsx) => new Engine({ http: realHttp, stateFile: path.join(dir, 'state', 'downloads.json'), fsx, settings: { baseDir: path.join(dir, 'dl'), sortFolders: false, retryBaseMs: 10, ...settings } });
const finished = (e, id, ms = 30000) => waitFor(() => ['completed', 'failed'].includes(e.get(id).state), ms);
const sameFile = (e, id, data) => assert.equal(sha256(fs.readFileSync(e.get(id).path)), sha256(data));

test('disk writes are collected into big blocks, not network-sized crumbs', async () => {
  const sizes = [];
  const counting = { ...fs, promises: { ...fs.promises, open: async (...a) => { const fh = await fs.promises.open(...a); const w = fh.write.bind(fh); fh.write = (b, o, l, p) => { sizes.push(l); return w(b, o, l, p); }; return fh; } } };
  const data = content(16 * MB, 1);
  const srv = await startServer({ '/w.bin': { data } });
  const dir = tmpDir(); const e = make(dir, { connections: 2, adaptive: false }, counting);
  const s = e.add({ url: srv.base + '/w.bin' }); await finished(e, s.id);
  sameFile(e, s.id, data);
  const median = sizes.sort((a, b) => a - b)[Math.floor(sizes.length / 2)];
  assert.ok(median >= 200 * 1024, `median write ${median} bytes in ${sizes.length} writes`);
  assert.ok(sizes.length < (16 * MB) / (150 * 1024), `${sizes.length} writes for 16 MB`);
  e.stop(); srv.close();
});

test('adaptive: stops adding connections when they do not help, uses all of them when they do', async () => {
  const data = content(14 * MB, 2);
  const shared = await startServer({ '/s.bin': { data, totalBps: 7 * MB, etag: '"s"' } });             // one shared speed cap: more connections cannot help
  let dir = tmpDir(); let e = make(dir, { connections: 16, adaptIntervalMs: 250 });
  let s = e.add({ url: shared.base + '/s.bin' }); await finished(e, s.id); sameFile(e, s.id, data);
  const used = shared.stats['/s.bin'].maxConc;
  assert.ok(used <= 8 && used >= 4, `with a shared cap it used ${used} connections`);
  e.stop(); shared.close();
  const each = await startServer({ '/p.bin': { data, bps: 1.5 * MB, etag: '"p"' } });                  // every connection is limited separately: more DO help
  dir = tmpDir(); e = make(dir, { connections: 12, adaptIntervalMs: 250 });
  s = e.add({ url: each.base + '/p.bin' }); await finished(e, s.id); sameFile(e, s.id, data);
  assert.ok(each.stats['/p.bin'].maxConc >= 8, `with per-connection limits it used ${each.stats['/p.bin'].maxConc} connections`);
  e.stop(); each.close();
  const fixed = await startServer({ '/f.bin': { data, totalBps: 7 * MB } });
  dir = tmpDir(); e = make(dir, { connections: 8, adaptive: false });
  s = e.add({ url: fixed.base + '/f.bin' }); await finished(e, s.id);
  assert.equal(fixed.stats['/f.bin'].maxConc, 8);                                                    // adaptive off: exactly what was asked for
  e.stop(); fixed.close();
});

test('a very slow connection is replaced, and its unfinished part is kept', async () => {
  const data = content(24 * MB, 3);
  const srv = await startServer({ '/slow.bin': { data, etag: '"x"', bpsFn: ({ start, attempt }) => (start === 0 && attempt === 1 ? 40 * 1024 : 6 * MB) } });   // the first connection of part 1 crawls
  const dir = tmpDir(); const e = make(dir, { connections: 6, adaptive: true, adaptIntervalMs: 250, slowAfterMs: 500 });
  const t0 = Date.now();
  const s = e.add({ url: srv.base + '/slow.bin' });
  await waitFor(() => e.snapshot(e.get(s.id)).recycled > 0 || e.get(s.id).state === 'completed', 20000);
  await finished(e, s.id);
  const secs = (Date.now() - t0) / 1000;
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error);
  sameFile(e, s.id, data);
  assert.ok(srv.stats['/slow.bin'].starts[0] >= 2, 'part 1 was requested again on a new connection');
  assert.ok(secs < 12, `took ${secs}s: the slow connection should not hold everything up`);          // 4 MB at 40 KB/s alone would take ~100 s
  e.stop(); srv.close();
});

test('a server that limits connections (429) is respected, and the download still completes', async () => {
  const data = content(12 * MB, 4);
  const srv = await startServer({ '/l.bin': { data, bps: 3 * MB, maxConcurrent: 3, etag: '"l"' } });
  const dir = tmpDir(); const e = make(dir, { connections: 8, adaptive: false });
  const s = e.add({ url: srv.base + '/l.bin' }); await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error); sameFile(e, s.id, data);
  assert.ok(srv.stats['/l.bin'].refused > 0, 'the server really refused some connections');
  assert.ok(e.hostLimit(new URL(srv.base).host) < 16, 'connections to that server were reduced');
  e.stop(); srv.close();
});

test('servers with broken range support: wrong part, or ranges ignored later', async () => {
  for (const flaw of [{ badRange: true }, { ignoreRangeAfterProbe: true }]) {
    const data = content(6 * MB, 5);
    const srv = await startServer({ '/b.bin': { data, etag: '"b"', ...flaw } });
    const dir = tmpDir(); const e = make(dir, { connections: 4 });
    const s = e.add({ url: srv.base + '/b.bin' }); await finished(e, s.id);
    assert.equal(e.get(s.id).state, 'completed', JSON.stringify(flaw) + ' ' + e.get(s.id).error);
    sameFile(e, s.id, data);
    assert.equal(e.get(s.id).noRanges, true);                                                         // it remembers and downloads in one stream
    e.stop(); srv.close();
  }
});

test('the file changes on the server in the middle of a download: no mixing, it restarts cleanly', async () => {
  const v1 = content(10 * MB, 6), v2 = content(10 * MB, 7);
  const srv = await startServer({ '/c.bin': { data: v1, etag: '"one"', bps: 3 * MB } });
  const dir = tmpDir(); const e = make(dir, { connections: 4 });
  const s = e.add({ url: srv.base + '/c.bin' });
  await waitFor(() => e.snapshot(e.get(s.id)).received > 2 * MB);
  srv.files['/c.bin'].data = v2; srv.files['/c.bin'].etag = '"two"';                                   // new version appears
  srv.dropConnections();                                                                              // the connections break, so every part must be requested again
  await finished(e, s.id);
  assert.equal(e.get(s.id).state, 'completed', e.get(s.id).error);
  sameFile(e, s.id, v2);
  e.stop(); srv.close();
});

test('retry limits: a connection that makes tiny progress and drops forever cannot loop forever', async () => {
  const srv = await startServer({ '/d.bin': { data: content(8 * MB, 8), dropAlways: 100 * 1024, etag: '"d"' } });
  const dir = tmpDir(); const e = make(dir, { connections: 2, maxRetries: 50, maxTotalRetries: 6 });
  const s = e.add({ url: srv.base + '/d.bin' }); await finished(e, s.id, 20000);
  assert.equal(e.get(s.id).state, 'failed'); assert.match(e.get(s.id).error, /kept failing/);
  e.stop(); srv.close();
});

test('backoff grows, is capped, and has jitter', () => {
  const e = make(tmpDir(), { retryBaseMs: 500 });
  const rng = (n) => Array.from({ length: 200 }, () => e._backoff(n));
  for (const [n, lo, hi] of [[1, 250, 500], [2, 500, 1000], [3, 1000, 2000], [20, 7500, 15000]]) { const v = rng(n); assert.ok(Math.min(...v) >= lo && Math.max(...v) <= hi, `attempt ${n}`); assert.ok(new Set(v).size > 20, `attempt ${n} has jitter`); }
  e.stop();
});

test('links with a user name and password work; the password is never kept in the link', async () => {
  const data = content(2 * MB, 9);
  const srv = await startServer({ '/secret.bin': { data, auth: 'bob:p@ss word' } });
  const dir = tmpDir(); const e = make(dir);
  const host = srv.base.replace('http://', '');
  const ok = e.add({ url: `http://bob:p%40ss%20word@${host}/secret.bin` });
  assert.equal(ok.url.includes('p%40ss'), false); assert.equal(ok.url.includes('@'), false);
  await finished(e, ok.id); assert.equal(e.get(ok.id).state, 'completed', e.get(ok.id).error); sameFile(e, ok.id, data);
  const bad = e.add({ url: `http://bob:wrong@${host}/secret.bin` }); await finished(e, bad.id);
  assert.equal(e.get(bad.id).state, 'failed'); assert.match(e.get(bad.id).error, /401.*login/);
  const none = e.add({ url: `${srv.base}/secret.bin` }); await finished(e, none.id); assert.match(e.get(none.id).error, /login/);
  assert.equal((await e.probeInfo(`http://bob:p%40ss%20word@${host}/secret.bin`)).ok, true);
  e.stop(); srv.close();
});

test('queue priority decides who starts next, and survives a restart', async () => {
  const srv = await startServer({});
  for (const n of ['a', 'b', 'c', 'd']) srv.files[`/${n}.bin`] = { data: content(1 * MB, 20), bps: 2 * MB };
  const dir = tmpDir(); const e = make(dir, { maxActive: 1 });
  const ids = ['a', 'b', 'c', 'd'].map((n) => e.add({ url: `${srv.base}/${n}.bin` }).id);
  await sleep(100); e.prioritize(ids[3]); e.prioritize(ids[2]);                                       // d, then c jumps ahead of b
  await waitFor(() => ids.every((id) => e.get(id).state === 'completed'), 30000);
  const order = Object.entries(srv.stats).sort((x, y) => x[1].headers[0].timestamp - y[1].headers[0].timestamp).map(([k]) => k);
  void order;
  const done = ids.map((id) => e.get(id).completedAt);
  assert.ok(done[0] < done[2] && done[2] < done[3] && done[3] < done[1], 'a finished first, then c (top priority), d, and b last: ' + done.join(','));
  assert.ok(e.get(ids[2]).priority > e.get(ids[3]).priority);
  e.stop(); srv.close();
});

test('live statistics: current, average and peak speed, remaining size, connections, history', async () => {
  const data = content(20 * MB, 10);
  const srv = await startServer({ '/st.bin': { data, bps: 0.6 * MB, etag: '"st"' } });
  const dir = tmpDir(); const e = make(dir, { connections: 4, adaptive: false });
  const s = e.add({ url: srv.base + '/st.bin' });
  await waitFor(() => e.snapshot(e.get(s.id)).speedHistory.length >= 3 && e.snapshot(e.get(s.id)).peakSpeed > 0, 15000);
  const x = e.snapshot(e.get(s.id));
  assert.equal(x.state, 'downloading');
  assert.ok(x.speed > 0 && x.avgSpeed > 0 && x.peakSpeed >= x.avgSpeed * 0.8, JSON.stringify({ sp: x.speed, avg: x.avgSpeed, peak: x.peakSpeed }));
  assert.equal(x.remaining, x.size - x.received); assert.ok(x.connections >= 1 && x.connections <= 4);
  assert.ok(x.avgSpeed > 1.2 * MB && x.avgSpeed < 3.6 * MB, `average ${x.avgSpeed} should be about 4 x 0.6 MB/s`);       // measured, not invented
  assert.ok(x.eta > 0); assert.ok(x.speedHistory.every((v) => v >= 0));
  await finished(e, s.id); e.stop(); srv.close();
});

test('state is saved while downloading, and never ahead of the data on disk', async () => {
  const data = content(12 * MB, 11);
  const srv = await startServer({ '/k.bin': { data, bps: 2 * MB, etag: '"k"' } });
  const dir = tmpDir(); const e = make(dir, { connections: 3, adaptive: false, checkpointMs: 150 });
  const s = e.add({ url: srv.base + '/k.bin' });
  const stateFile = path.join(dir, 'state', 'downloads.json');
  await waitFor(() => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).items[0].ranges.some((r) => r.pos - r.start > MB); } catch { return false; } }, 15000);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')).items[0];
  assert.equal(saved.state === 'downloading' || saved.state === 'probing', true);                   // saved DURING the download, not only at the end
  const onDisk = fs.readFileSync(e.get(s.id).tmpPath);
  for (const r of saved.ranges) assert.equal(sha256(onDisk.subarray(r.start, r.pos)), sha256(data.subarray(r.start, r.pos)), `range ${r.start}`);
  await finished(e, s.id); e.stop(); srv.close();
});

test('REAL CRASH: the process is killed mid-download, and the next start continues from saved data', async () => {
  const data = content(24 * MB, 12);
  const srv = await startServer({ '/crash.bin': { data, bps: 1.5 * MB, etag: '"crash"' } });
  const dir = tmpDir(); const stateFile = path.join(dir, 'state', 'downloads.json'); const base = path.join(dir, 'dl');
  const child = spawn(process.execPath, [path.join(__dirname, 'crash-child.js'), stateFile, base, srv.base + '/crash.bin'], { stdio: 'ignore' });
  await waitFor(() => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).items[0].ranges.reduce((s, r) => s + r.pos - r.start, 0) > 4 * MB; } catch { return false; } }, 25000);
  child.kill('SIGKILL');                                                                              // no warning, no cleanup
  await new Promise((r) => child.on('exit', r));
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')).items[0];
  const had = saved.ranges.reduce((s, r) => s + r.pos - r.start, 0);
  assert.ok(had > 4 * MB && had < 24 * MB && saved.state !== 'completed');
  const before = srv.stats['/crash.bin'].bytes;
  srv.files['/crash.bin'].bps = 0;
  const e = new Engine({ http: realHttp, stateFile, settings: { baseDir: base, sortFolders: false, connections: 4 } });
  await e.load();
  const item = e.list()[0];
  assert.ok(['queued', 'probing', 'downloading'].includes(item.state), item.state);                      // picked up automatically
  await finished(e, item.id);
  assert.equal(e.get(item.id).state, 'completed', e.get(item.id).error); sameFile(e, item.id, data);
  const refetched = srv.stats['/crash.bin'].bytes - before;
  assert.ok(refetched < 24 * MB - had + 2 * MB, `refetched ${refetched} bytes although ${had} were saved`);
  e.stop(); srv.close();
});

test('cancel during a download removes the partial file and frees the slot', async () => {
  const srv = await startServer({ '/x.bin': { data: content(20 * MB, 13), bps: 1 * MB }, '/y.bin': { data: content(1 * MB, 14) } });
  const dir = tmpDir(); const e = make(dir, { maxActive: 1 });
  const a = e.add({ url: srv.base + '/x.bin' }), b = e.add({ url: srv.base + '/y.bin' });
  await waitFor(() => e.snapshot(e.get(a.id)).received > 0.5 * MB);
  const tmp = e.get(a.id).tmpPath; await e.remove(a.id);
  assert.equal(fs.existsSync(tmp), false); await finished(e, b.id); assert.equal(e.get(b.id).state, 'completed');       // the queue moved on by itself
  await waitFor(() => srv.stats['/x.bin'].conc === 0, 5000);                                           // its connections are really closed
  e.stop(); srv.close();
});
