'use strict';
// A small web server that misbehaves on purpose, so the download engine can be tested for real.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmpDir = (p = 'fetchly-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

function content(size, seed = 1) {                       // deterministic, not compressible
  const b = Buffer.allocUnsafe(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b[i] = x & 255; }
  return b;
}

/** files: { '/a.bin': { data, noRange, bps, failFirst, dropOnce, etag, cd, noLength, status } } */
const openServers = new Set();
function closeAll() { for (const s of openServers) s.close(); openServers.clear(); }

/** files: { '/a.bin': { data, noRange, bps, bpsFn, totalBps, maxConcurrent, badRange, ignoreRangeAfterProbe, auth, dropAlways, failFirst, dropOnce, etag, cd, noLength, status } } */
function startServer(files) {
  const stats = {};
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const f = files[url.pathname];
    const st = (stats[url.pathname] ||= { requests: 0, bytes: 0, conc: 0, maxConc: 0, failed: 0, dropped: 0, headers: [], ranges: [], starts: {}, refused: 0 });
    st.requests += 1; st.headers.push(req.headers);
    if (url.pathname === '/redirect' && files['/redirect'].to) { res.writeHead(302, { Location: files['/redirect'].to }); return res.end(); }
    if (!f) { res.writeHead(404); return res.end('nope'); }
    if (f.auth && req.headers.authorization !== 'Basic ' + Buffer.from(f.auth).toString('base64')) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); return res.end(); }
    if (f.status) { res.writeHead(f.status); return res.end('error'); }
    if (f.failFirst && st.failed < f.failFirst) { st.failed += 1; res.writeHead(503, { 'Retry-After': '0' }); return res.end('busy'); }
    if (f.maxConcurrent && st.conc >= f.maxConcurrent) { st.refused += 1; res.writeHead(429, { 'Retry-After': '0' }); return res.end('too many connections'); }
    const body = f.data;                                         // a response is a snapshot: a new version only shows in NEW requests
    const total = body.length;
    let a = 0, b = total - 1, status = 200;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const wantsRange = m && !f.noRange;
    const start = m ? (m[1] === '' ? total - Number(m[2]) : Number(m[1])) : 0;
    if (wantsRange && !(f.ignoreRangeAfterProbe && start > 0)) {
      a = start;
      b = m[1] !== '' && m[2] !== '' ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (a >= total) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); return res.end(); }
      status = 206;
    }
    const attemptNo = (st.starts[a] = (st.starts[a] || 0) + 1);
    st.ranges.push(`${a}-${b}`);
    const h = { 'Content-Type': 'application/octet-stream' };
    if (!f.noRange) h['Accept-Ranges'] = 'bytes';
    if (f.etag) h.ETag = f.etag;
    if (f.cd) h['Content-Disposition'] = f.cd;
    if (status === 206) h['Content-Range'] = `bytes ${f.badRange && a > 0 ? 0 : a}-${b}/${total}`;
    if (!f.noLength) h['Content-Length'] = String(b - a + 1);
    res.writeHead(status, h);
    st.conc += 1; st.maxConc = Math.max(st.maxConc, st.conc);
    const drop = (f.dropOnce && st.dropped === 0 && b - a > 600 * 1024) ? 300 * 1024 : (f.dropAlways && b - a > f.dropAlways ? f.dropAlways : 0);
    if (f.dropOnce && drop) st.dropped = 1;
    const bps = f.bpsFn ? f.bpsFn({ start: a, attempt: attemptNo, request: st.requests }) : f.bps;
    try {
      for (let off = a; off <= b; off += 64 * 1024) {
        const end = Math.min(b, off + 64 * 1024 - 1);
        if (drop && off - a >= drop) { req.socket.destroy(); break; }
        if (res.destroyed) break;
        if (f.totalBps) {                                           // one shared speed cap for every connection together
          const nowT = Date.now(); f._next = Math.max(nowT, f._next || 0) + ((end - off + 1) / f.totalBps) * 1000;
          const wait = f._next - nowT - 100; if (wait > 0) await sleep(wait);
        }
        if (!res.write(body.subarray(off, end + 1))) await new Promise((r) => res.once('drain', r));
        st.bytes += end - off + 1;
        if (bps) await sleep(((end - off + 1) / bps) * 1000);
      }
      if (!res.destroyed) res.end();
    } finally { st.conc -= 1; }
  });
  const data = (f, a, b) => f.data.subarray(a, b + 1);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const handle = { dropConnections: () => server.closeAllConnections(), base: `http://127.0.0.1:${server.address().port}`, port: server.address().port, stats, files, close: () => { server.closeAllConnections(); server.close(); openServers.delete(handle); } };
    openServers.add(handle);
    resolve(handle);
  }));
}

async function waitFor(fn, ms = 15000, step = 20) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(step);
  }
}

module.exports = { closeAll, startServer, content, sha256, tmpDir, sleep, waitFor };
