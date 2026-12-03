'use strict';
// The download engine: no windows, no Electron. Give it a network layer and a state file.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Limiter, sleep } = require('./limiter');
const names = require('./names');

const MB = 1024 * 1024;
const MIN_SEGMENT = 1 * MB;            // never make parts smaller than this
const STEAL_MIN = 2 * MB;              // an idle connection only takes over a part if this much is left
const ACTIVE = new Set(['probing', 'downloading', 'verifying']);
const SAVE_KEYS = ['id', 'url', 'finalUrl', 'filename', 'dir', 'dirAuto', 'path', 'tmpPath', 'size', 'ranges', 'acceptRanges',
  'etag', 'lastModified', 'state', 'error', 'referrer', 'cookies', 'userAgent', 'checksum', 'verified', 'connections',
  'createdAt', 'completedAt', 'probed', 'seq'];

class HttpError extends Error {
  constructor(status) { super(`The server answered HTTP ${status}`); this.status = status; }
}
const retryableStatus = (s) => s === 408 || s === 425 || s === 429 || s >= 500;
const doneBytes = (item) => item.ranges.reduce((s, r) => s + Math.max(0, (r.end >= 0 ? Math.min(r.pos, r.end + 1) : r.pos) - r.start), 0);
const rangeDone = (r) => r.end >= 0 && r.pos > r.end;

const ALGOS = { 32: 'md5', 40: 'sha1', 64: 'sha256', 96: 'sha384', 128: 'sha512' };
function parseChecksum(text) {
  if (!text) return null;
  const m = /^(?:(md5|sha1|sha256|sha384|sha512)\s*[:=]\s*)?([0-9a-f]+)$/i.exec(String(text).trim());
  const hex = m && m[2].toLowerCase();
  const algo = m && (m[1] ? m[1].toLowerCase() : ALGOS[hex.length]);
  if (!m || !algo || !Object.values(ALGOS).includes(algo)) throw new Error('This checksum is not recognised (use MD5, SHA-1, SHA-256 or SHA-512 as hex)');
  return { algo, hex };
}

/** For the progress picture: how much of each slice of the file is already downloaded (0..1). */
function coverage(ranges, size, buckets = 48) {
  const out = new Array(buckets).fill(0);
  if (!(size > 0)) return out;
  for (let i = 0; i < buckets; i++) {
    const a = (i * size) / buckets, b = ((i + 1) * size) / buckets;
    let have = 0;
    for (const r of ranges) {
      const lo = Math.max(a, r.start), hi = Math.min(b, r.end >= 0 ? Math.min(r.pos, r.end + 1) : r.pos);
      if (hi > lo) have += hi - lo;
    }
    out[i] = Math.min(1, have / (b - a));
  }
  return out;
}

class Engine extends EventEmitter {
  constructor({ http, stateFile, settings = {}, fsx = fs, now = () => Date.now() }) {
    super();
    this.http = http; this.stateFile = stateFile; this.fs = fsx; this.now = now;
    this.settings = {
      baseDir: '', sortFolders: true, maxActive: 3, connections: 8, speedLimit: 0, maxRetries: 6, retryBaseMs: 500,
      resumeOnStart: true, stallMs: 30000, probeTimeoutMs: 20000,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
      ...settings,
    };
    this.items = new Map(); this.runs = new Map(); this.rt = new Map();
    this.limiter = new Limiter(this.settings.speedLimit);
    this._seq = 0; this._pending = new Set(); this._emitTimer = null; this._saveTimer = null; this._speedTimer = null;
  }

  // ------------------------------------------------------------------ public API
  configure(partial) {
    Object.assign(this.settings, partial || {});
    this.limiter.setRate(this.settings.speedLimit);
    this._pump();
  }

  async load() {
    let data = null;
    try { data = JSON.parse(await this.fs.promises.readFile(this.stateFile, 'utf8')); } catch { /* first run */ }
    for (const raw of (data && Array.isArray(data.items) ? data.items : [])) {
      if (!raw || !raw.id || !raw.url) continue;
      const item = { ranges: [], ...raw };
      if (ACTIVE.has(item.state)) item.state = this.settings.resumeOnStart ? 'queued' : 'paused';
      this.items.set(item.id, item);
      this._seq = Math.max(this._seq, (item.seq || 0) + 1);
    }
    this._startTimers();
    this._pump();
  }

  list() { return [...this.items.values()].sort((a, b) => b.seq - a.seq).map((i) => this.snapshot(i)); }
  get(id) { return this.items.get(id) || null; }

  add(o) {
    let u;
    try { u = new URL(o.url); } catch { throw new Error('This is not a valid link'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https links are supported');
    const given = o.filename ? names.sanitizeFilename(path.basename(String(o.filename).replace(/\\/g, '/')), '') : '';
    const item = {
      id: crypto.randomUUID(), url: u.href, finalUrl: null, filename: given, dir: o.dir || null, dirAuto: !o.dir,
      path: null, tmpPath: null, size: -1, ranges: [], acceptRanges: false, etag: null, lastModified: null,
      state: o.startPaused ? 'paused' : 'queued', error: null, referrer: o.referrer || null, cookies: o.cookies || null,
      userAgent: o.userAgent || null, checksum: parseChecksum(o.checksum), verified: null,
      connections: Math.max(0, Math.min(16, Number(o.connections) || 0)), createdAt: this.now(), completedAt: null,
      probed: false, seq: this._seq++,
    };
    this.items.set(item.id, item);
    this._startTimers();
    this._touch(item); this._save(); this._pump();
    return this.snapshot(item);
  }

  pause(id) {
    const item = this.items.get(id);
    if (!item) return;
    const run = this.runs.get(id);
    if (run) { run.intent = 'paused'; run.ctl.abort(); }
    else if (item.state === 'queued') { item.state = 'paused'; this._touch(item); this._save(); }
  }

  resume(id) {
    const item = this.items.get(id);
    if (!item || (item.state !== 'paused' && item.state !== 'failed')) return;
    item.state = 'queued'; item.error = null;
    this._touch(item); this._save(); this._pump();
  }

  retry(id) { this.resume(id); }
  pauseAll() { for (const id of this.items.keys()) this.pause(id); }
  resumeAll() { for (const id of this.items.keys()) this.resume(id); }

  async remove(id, { deleteFile = false } = {}) {
    const item = this.items.get(id);
    if (!item) return false;
    const run = this.runs.get(id);
    if (run) { run.intent = 'removed'; run.ctl.abort(); await run.promise; }
    this.items.delete(id); this.rt.delete(id);
    const rm = async (p) => { if (p) { try { await this.fs.promises.unlink(p); } catch { /* already gone */ } } };
    await rm(item.tmpPath);
    if (deleteFile && item.state === 'completed') await rm(item.path);
    this._save(); this.emit('removed', [id]); this._pump();
    return true;
  }

  async clearCompleted() {
    const ids = [...this.items.values()].filter((i) => i.state === 'completed').map((i) => i.id);
    for (const id of ids) await this.remove(id);
    return ids.length;
  }

  /** Look at a link without downloading it (for the "Add" window). */
  async probeInfo(url) {
    try {
      const info = await this._probe(url, this._headers({}), null);
      return { ok: true, filename: info.filename || names.filenameFromUrl(info.finalUrl), size: info.size, acceptRanges: info.acceptRanges, finalUrl: info.finalUrl };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  snapshot(item) {
    const rt = this.rt.get(item.id) || {};
    const received = doneBytes(item);
    const size = item.size;
    const speed = ACTIVE.has(item.state) ? (rt.speed || 0) : 0;
    let host = '';
    try { host = new URL(item.url).hostname; } catch { /* ignore */ }
    return {
      id: item.id, url: item.url, host, filename: item.filename || names.filenameFromUrl(item.url), dir: item.dir, path: item.state === 'completed' ? item.path : null,
      size, received: item.state === 'completed' && size > 0 ? size : received, state: item.state, error: item.error,
      speed, eta: speed > 0 && size > 0 ? Math.ceil((size - received) / speed) : null,
      category: names.categoryFor(item.filename || item.url), createdAt: item.createdAt, completedAt: item.completedAt,
      verified: item.verified, hasChecksum: !!item.checksum, resumable: !!item.acceptRanges,
      connections: (this.runs.get(item.id) || {}).active || 0,
      map: item.state === 'completed' ? new Array(48).fill(1) : coverage(item.ranges, size),
    };
  }

  async flush() {
    clearTimeout(this._saveTimer); this._saveTimer = null;
    await this._write();
  }

  stop() { clearInterval(this._speedTimer); this._speedTimer = null; }

  /** Quit cleanly: unfinished downloads are saved and start again by themselves next time. */
  async shutdown() {
    const runs = [...this.runs.values()];
    for (const r of runs) { r.intent = 'shutdown'; r.ctl.abort(); }
    await Promise.all(runs.map((r) => r.promise));
    await this.flush();
    this.stop();
  }

  // ------------------------------------------------------------------ scheduling
  _pump() {
    const queued = [...this.items.values()].filter((i) => i.state === 'queued' && !this.runs.has(i.id)).sort((a, b) => a.seq - b.seq);
    while (this.runs.size < this.settings.maxActive && queued.length) this._start(queued.shift());
  }

  _start(item) {
    const run = { ctl: new AbortController(), intent: null, fatal: null, fh: null, active: 0, promise: null };
    this.runs.set(item.id, run);
    item.state = 'probing'; item.error = null;
    this._touch(item);
    run.promise = this._run(item, run);
  }

  async _run(item, run) {
    const { signal } = run.ctl;
    try {
      await this._prepare(item, run);
      item.state = 'downloading'; this._touch(item);
      await this._transfer(item, run);
      if (signal.aborted) throw new Error('aborted');
      await this._finish(item, run);
    } catch (e) {
      if (run.fatal) { item.state = 'failed'; item.error = run.fatal.message; }
      else if (signal.aborted) { if (run.intent === 'paused') item.state = 'paused'; else if (run.intent === 'shutdown') item.state = 'queued'; }
      else { item.state = 'failed'; item.error = e.message || String(e); }
    } finally {
      if (run.fh) { try { await run.fh.close(); } catch { /* ignore */ } }
      this.runs.delete(item.id);
      const rt = this.rt.get(item.id); if (rt) rt.speed = 0;
      if (this.items.has(item.id)) { this._touch(item); this._save(); }
      this._pump();
    }
  }

  _headers(item) {
    const h = { 'Accept-Encoding': 'identity', 'User-Agent': item.userAgent || this.settings.userAgent };
    if (item.referrer) h.Referer = item.referrer;
    if (item.cookies) h.Cookie = item.cookies;
    return h;
  }

  async _probe(url, baseHeaders, signal) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(), this.settings.probeTimeoutMs);
    let res;
    try {
      res = await this.http.request(url, { headers: { ...baseHeaders, Range: 'bytes=0-0' }, signal: ctl.signal });
      const h = res.headers;
      let size = -1, ranges = false;
      if (res.status === 206) {
        const m = /\/(\d+)\s*$/.exec(h.get('content-range') || '');
        if (m) { size = Number(m[1]); ranges = true; }
      } else if (res.status === 200) {
        const cl = h.get('content-length');
        size = cl !== null && Number.isFinite(Number(cl)) ? Number(cl) : -1;
      } else if (res.status === 416) {
        size = 0;
      } else {
        throw new HttpError(res.status);
      }
      return { finalUrl: res.url || url, size, acceptRanges: ranges, etag: h.get('etag'), lastModified: h.get('last-modified'),
        filename: names.filenameFromContentDisposition(h.get('content-disposition')) };
    } catch (e) {
      if (!signal || !signal.aborted) { if (e.name === 'AbortError') throw new Error('The server did not answer in time'); }
      throw e;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (res) res.close(); else ctl.abort();
    }
  }

  /** Try again (with growing pauses) when a server is busy or the network blips; give up on real errors like 404. */
  async _withRetry(fn, signal) {
    let attempt = 0;
    for (;;) {
      try { return await fn(); } catch (err) {
        if (signal && signal.aborted) throw err;
        if (err.fatal || (err instanceof HttpError && !retryableStatus(err.status))) throw err;
        attempt += 1;
        if (attempt > this.settings.maxRetries) throw err;
        await sleep(Math.min(15000, this.settings.retryBaseMs * 2 ** (attempt - 1)), signal);
      }
    }
  }

  _resetProgress(item) { item.ranges = []; item.error = null; item.verified = null; }

  async _prepare(item, run) {
    const info = await this._withRetry(() => this._probe(item.url, this._headers(item), run.ctl.signal), run.ctl.signal);
    const changed = item.probed && ((item.size !== info.size) ||
      (item.etag && info.etag && item.etag !== info.etag) ||
      (item.lastModified && info.lastModified && item.lastModified !== info.lastModified));
    if (changed) this._resetProgress(item);
    Object.assign(item, { finalUrl: info.finalUrl, size: info.size, acceptRanges: info.acceptRanges && info.size > 0,
      etag: info.etag, lastModified: info.lastModified, probed: true });
    if (!item.path) {
      const name = names.sanitizeFilename(item.filename || info.filename || names.filenameFromUrl(info.finalUrl));
      item.filename = name;
      if (item.dirAuto || !item.dir) {
        const base = this.settings.baseDir || '.';
        item.dir = this.settings.sortFolders ? path.join(base, names.categoryFor(name)) : base;
      }
      await this.fs.promises.mkdir(item.dir, { recursive: true });
      item.path = names.uniquePath(item.dir, name, (p) => this.fs.existsSync(p));
      item.tmpPath = item.path + '.fetchly';
    }
    let exists = true;
    try { await this.fs.promises.access(item.tmpPath); } catch { exists = false; }
    if (!exists) this._resetProgress(item);
    run.fh = await this.fs.promises.open(item.tmpPath, exists ? 'r+' : 'w+');
    if (info.size >= 0) {
      const st = await run.fh.stat();
      if (st.size !== info.size) await run.fh.truncate(info.size);
    } else {
      this._resetProgress(item);                         // unknown length: cannot resume, start clean
      await run.fh.truncate(0);
    }
    if (!item.acceptRanges && item.ranges.length && item.ranges.some((r) => r.pos > r.start)) this._resetProgress(item);   // cannot resume: start over
    if (!item.ranges.length) item.ranges = this._plan(item);
  }

  _plan(item) {
    const size = item.size;
    if (size === 0) return [];
    if (item.acceptRanges && size >= 2 * MIN_SEGMENT) {
      const want = item.connections || this.settings.connections;
      const n = Math.max(1, Math.min(want, Math.floor(size / MIN_SEGMENT)));
      const part = Math.ceil(size / n);
      const out = [];
      for (let i = 0; i < n; i++) {
        const start = i * part, end = Math.min(size - 1, start + part - 1);
        if (start <= end) out.push({ start, end, pos: start });
      }
      return out;
    }
    return [{ start: 0, end: size > 0 ? size - 1 : -1, pos: 0 }];       // one stream (end -1 = until the server stops)
  }

  // ------------------------------------------------------------------ transferring
  _claim(item) {
    let r = item.ranges.find((x) => !x.claimed && !rangeDone(x));
    if (!r && item.acceptRanges) {                                       // idle connection: split the biggest running part
      let victim = null, most = 0;
      for (const x of item.ranges) { const left = x.end - x.pos + 1; if (x.claimed && x.end >= 0 && left > most) { most = left; victim = x; } }
      if (victim && most >= STEAL_MIN) {
        const mid = victim.pos + Math.floor(most / 2);
        r = { start: mid, end: victim.end, pos: mid };
        victim.end = mid - 1;
        item.ranges.push(r);
      }
    }
    if (r) r.claimed = true;
    return r || null;
  }

  async _transfer(item, run) {
    const open = item.ranges.filter((r) => !rangeDone(r)).length;
    const workers = Math.max(1, Math.min(open, item.connections || this.settings.connections));
    const worker = async () => {
      for (;;) {
        if (run.ctl.signal.aborted) return;
        const r = this._claim(item);
        if (!r) return;
        run.active += 1;
        try { await this._fetchRange(item, r, run); } finally { run.active -= 1; r.claimed = false; }
      }
    };
    await Promise.all(Array.from({ length: workers }, () => worker().catch((e) => {
      if (!run.ctl.signal.aborted && !run.fatal) { run.fatal = e; run.ctl.abort(); }
    })));
    for (const r of item.ranges) delete r.claimed;
  }

  async _fetchRange(item, r, run) {
    const { signal } = run.ctl;
    let attempt = 0;
    for (;;) {
      if (r.end >= 0 && r.pos > r.end) return;
      const before = r.pos;
      const reqCtl = new AbortController();
      const onAbort = () => reqCtl.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let res;
      try {
        const headers = this._headers(item);
        const ranged = item.acceptRanges;
        if (!ranged) r.pos = r.start;                                   // no resume support: every try starts from the top
        if (ranged) { headers.Range = `bytes=${r.pos}-${r.end >= 0 ? r.end : ''}`; if (item.etag && !/^W\//.test(item.etag)) headers['If-Range'] = item.etag; }
        res = await this.http.request(item.finalUrl || item.url, { headers, signal: reqCtl.signal });
        if (ranged) {
          if (res.status === 206) {
            const m = /bytes\s+(\d+)-/.exec(res.headers.get('content-range') || '');
            if (!m || Number(m[1]) !== r.pos) { const err = new Error('The server sent the wrong part of the file'); err.fatal = true; throw err; }
          } else if (res.status === 200) {
            const err = new Error('The file on the server changed, or it stopped allowing resume. Start the download again.'); err.fatal = true; throw err;
          } else throw new HttpError(res.status);
        } else if (res.status !== 200) throw new HttpError(res.status);
        await this._pipe(item, r, res, run, reqCtl);
        return;
      } catch (e) {
        if (signal.aborted) throw e;
        if (e.fatal || (e instanceof HttpError && !retryableStatus(e.status))) throw e;
        if (r.pos > before) attempt = 0;                                  // it made progress, so the counter starts over
        attempt += 1;
        if (attempt > this.settings.maxRetries) throw e instanceof HttpError ? e : new Error(`The connection kept failing (${e.cause && e.cause.code ? e.cause.code : e.message})`);
        let wait = Math.min(15000, this.settings.retryBaseMs * 2 ** (attempt - 1));
        const ra = res && Number(res.headers.get('retry-after'));
        if (ra > 0) wait = Math.min(30000, ra * 1000);
        await sleep(wait, signal);
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (res) res.close();
      }
    }
  }

  async _pipe(item, r, res, run, reqCtl) {
    const { signal } = run.ctl;
    let stall;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => reqCtl.abort(), this.settings.stallMs); };
    try {
      arm();
      for await (const chunk of res.body) {
        arm();
        if (signal.aborted) throw new Error('aborted');
        let buf = chunk;
        if (r.end >= 0) {
          const room = r.end - r.pos + 1;
          if (room <= 0) break;
          if (buf.length > room) buf = buf.subarray(0, room);
        }
        await this.limiter.take(buf.length, signal);
        if (signal.aborted) throw new Error('aborted');
        await run.fh.write(buf, 0, buf.length, r.pos);
        r.pos += buf.length;
        if (r.end >= 0 && r.pos > r.end) break;
      }
    } finally { clearTimeout(stall); }
    if (r.end < 0) { r.end = r.pos - 1; item.size = r.pos; }             // length was unknown: now we know
    else if (r.pos <= r.end) throw new Error('The connection closed early');
  }

  async _finish(item, run) {
    if (!item.ranges.every(rangeDone)) throw new Error('The download is incomplete');
    if (item.size >= 0 && doneBytes(item) !== item.size) throw new Error('The downloaded size does not match the file size');
    await run.fh.close(); run.fh = null;
    let target = item.path;
    if (this.fs.existsSync(target)) target = names.uniquePath(item.dir, path.basename(item.path), (p) => this.fs.existsSync(p));
    await this.fs.promises.rename(item.tmpPath, target);
    item.path = target; item.filename = path.basename(target); item.tmpPath = null;
    if (item.checksum) {
      item.state = 'verifying'; this._touch(item);
      item.verified = await this._hash(target, item.checksum.algo, run.ctl.signal) === item.checksum.hex;
    }
    item.state = 'completed'; item.completedAt = this.now();
  }

  _hash(file, algo, signal) {
    return new Promise((resolve, reject) => {
      const h = crypto.createHash(algo);
      const s = this.fs.createReadStream(file);
      s.on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
      if (signal) signal.addEventListener('abort', () => { s.destroy(); reject(new Error('aborted')); }, { once: true });
    });
  }

  // ------------------------------------------------------------------ bookkeeping
  _startTimers() {
    if (this._speedTimer) return;
    this._speedTimer = setInterval(() => this._tick(), 500);
    if (this._speedTimer.unref) this._speedTimer.unref();
  }

  _tick() {
    for (const item of this.items.values()) {
      if (!ACTIVE.has(item.state)) continue;
      const got = doneBytes(item);
      const rt = this.rt.get(item.id) || { last: got, speed: 0 };
      const inst = (got - rt.last) * 2;                                   // bytes per second over 0.5 s
      rt.speed = rt.speed ? rt.speed * 0.6 + inst * 0.4 : inst;
      rt.last = got;
      this.rt.set(item.id, rt);
      this._touch(item);
    }
  }

  _touch(item) {
    this._pending.add(item.id);
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      const out = [];
      for (const id of this._pending) { const it = this.items.get(id); if (it) out.push(this.snapshot(it)); }
      this._pending.clear();
      if (out.length) this.emit('update', out);
    }, 200);
    if (this._emitTimer.unref) this._emitTimer.unref();
  }

  _save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this._write().catch(() => {}); }, 400);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  async _write() {
    const items = [...this.items.values()].map((i) => {
      const o = {};
      for (const k of SAVE_KEYS) o[k] = k === 'ranges' ? i.ranges.map(({ start, end, pos }) => ({ start, end, pos })) : i[k];
      return o;
    });
    const dir = path.dirname(this.stateFile);
    await this.fs.promises.mkdir(dir, { recursive: true });
    const tmp = this.stateFile + '.tmp';
    await this.fs.promises.writeFile(tmp, JSON.stringify({ version: 1, items }));
    await this.fs.promises.rename(tmp, this.stateFile);
  }
}

module.exports = { Engine, HttpError, coverage, parseChecksum, MB };
