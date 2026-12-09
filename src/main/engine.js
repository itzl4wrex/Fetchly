'use strict';
// The download engine. No windows, no Electron: give it a network layer and a state file.
//
// How a download works:
//   1. Probe the link (one tiny ranged request) to learn size, resume support and validators (ETag / Last-Modified).
//   2. Pre-size one ".fetchly" file and split it into disjoint byte ranges. Connections write ONLY inside their own
//      range, so writes can never overlap. The file keeps its ".fetchly" name until it is complete and verified.
//   3. A manager watches every connection: it adds connections while throughput keeps growing, stops when it does
//      not, replaces connections that are much slower than the rest, and backs off when a server pushes back (429/503).
//   4. Progress is checkpointed (after the data is flushed to disk), so a crash or power cut resumes from real data.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Limiter, sleep } = require('./limiter');
const names = require('./names');

const MB = 1024 * 1024;
const MIN_SEGMENT = 1 * MB;                 // never make parts smaller than this
const STEAL_MIN = 2 * MB;                   // an idle connection only takes over a part if this much is left
const MAX_CONNECTIONS = 16;
const ACTIVE = new Set(['probing', 'downloading', 'verifying']);
const SAVE_KEYS = ['id', 'url', 'finalUrl', 'filename', 'dir', 'dirAuto', 'path', 'tmpPath', 'size', 'ranges', 'acceptRanges',
  'etag', 'lastModified', 'state', 'error', 'referrer', 'cookies', 'userAgent', 'checksum', 'verified', 'connections',
  'createdAt', 'completedAt', 'probed', 'seq', 'priority', 'auth', 'noRanges', 'restarts'];

function describeStatus(s) {
  const base = `The server answered HTTP ${s}`;
  if (s === 401 || s === 407) return `${base}: this download needs a login`;
  if (s === 403) return `${base}: access was refused (it may need your browser session or a login)`;
  if (s === 404 || s === 410) return `${base}: the file was not found`;
  if (s === 429) return `${base}: too many requests`;
  return base;
}
class HttpError extends Error { constructor(status) { super(describeStatus(status)); this.status = status; } }
const retryableStatus = (s) => s === 408 || s === 425 || s === 429 || s >= 500;
const doneBytes = (item) => item.ranges.reduce((s, r) => s + Math.max(0, (r.end >= 0 ? Math.min(r.pos, r.end + 1) : r.pos) - r.start), 0);
const rangeDone = (r) => r.end >= 0 && r.pos > r.end;
const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

const ALGOS = { 32: 'md5', 40: 'sha1', 64: 'sha256', 96: 'sha384', 128: 'sha512' };
function parseChecksum(text) {
  if (!text) return null;
  const m = /^(?:(md5|sha1|sha256|sha384|sha512)\s*[:=]\s*)?([0-9a-f]+)$/i.exec(String(text).trim());
  const hex = m && m[2].toLowerCase();
  const algo = m && (m[1] ? m[1].toLowerCase() : ALGOS[hex.length]);
  if (!m || !algo || !Object.values(ALGOS).includes(algo)) throw new Error('This checksum is not recognised (use MD5, SHA-1, SHA-256 or SHA-512 as hex)');
  return { algo, hex };
}

/** For the progress picture: how much of each slice of the file is downloaded (0..1). */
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

/** A limit on how many things may happen at once (connections overall, connections per server). */
class Gate {
  constructor(limit) { this.limit = limit; this.used = 0; this.queue = []; }
  acquire(signal) {
    return new Promise((resolve, reject) => {
      const grant = () => { this.used += 1; let done = false; resolve(() => { if (!done) { done = true; this.used -= 1; this._drain(); } }); };
      if (this.used < this.limit) return grant();
      const w = { grant, reject };
      this.queue.push(w);
      if (signal) {
        const onAbort = () => { const i = this.queue.indexOf(w); if (i >= 0) { this.queue.splice(i, 1); reject(new Error('aborted')); } };
        if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      }
      return undefined;
    });
  }
  setLimit(n) { this.limit = Math.max(1, n); this._drain(); }
  _drain() { while (this.queue.length && this.used < this.limit) this.queue.shift().grant(); }
}

class Engine extends EventEmitter {
  constructor({ http, stateFile, settings = {}, fsx = fs, now = () => Date.now() }) {
    super();
    this.http = http; this.stateFile = stateFile; this.fs = fsx; this.now = now;
    this.settings = {
      baseDir: '', sortFolders: true, maxActive: 3, connections: 8, speedLimit: 0,
      adaptive: true, resumeOnStart: true, autoRetry: true, maxRetries: 6, maxTotalRetries: 80, retryBaseMs: 500,
      maxTotalConnections: 32, perHostMax: 16, adaptIntervalMs: 1000, slowAfterMs: 6000, checkpointMs: 2000, writeBufferKB: 256,
      stallMs: 30000, probeTimeoutMs: 20000,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
      ...settings,
    };
    this.items = new Map(); this.runs = new Map(); this.rt = new Map(); this.hostGates = new Map();
    this.limiter = new Limiter(this.settings.speedLimit);
    this.gate = new Gate(this.settings.maxTotalConnections);
    this._seq = 0; this._pending = new Set(); this._emitTimer = null; this._saveTimer = null; this._speedTimer = null; this._tickN = 0;
  }

  // ------------------------------------------------------------------ public API
  configure(partial) {
    Object.assign(this.settings, partial || {});
    this.limiter.setRate(this.settings.speedLimit);
    this.gate.setLimit(this.settings.maxTotalConnections);
    for (const g of this.hostGates.values()) g.setLimit(this.settings.perHostMax);
    this._pump();
  }

  async load() {
    let data = null;
    try { data = JSON.parse(await this.fs.promises.readFile(this.stateFile, 'utf8')); } catch { /* first run */ }
    for (const raw of (data && Array.isArray(data.items) ? data.items : [])) {
      if (!raw || !raw.id || !raw.url) continue;
      const item = { ranges: [], priority: 0, ...raw };
      if (ACTIVE.has(item.state)) item.state = this.settings.resumeOnStart ? 'queued' : 'paused';
      this.items.set(item.id, item);
      this._seq = Math.max(this._seq, (item.seq || 0) + 1);
    }
    this._startTimers();
    this._pump();
  }

  list() { return [...this.items.values()].sort((a, b) => b.seq - a.seq).map((i) => this.snapshot(i)); }
  get(id) { return this.items.get(id) || null; }
  hostLimit(host) { const g = this.hostGates.get(host); return g ? g.limit : this.settings.perHostMax; }

  add(o) {
    let u;
    try { u = new URL(o.url); } catch { throw new Error('This is not a valid link'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https links are supported');
    let auth = null;
    if (u.username || u.password) {                                       // https://user:password@host/file: fetch refuses these, so use a header
      auth = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
      u.username = ''; u.password = '';
    }
    const given = o.filename ? names.sanitizeFilename(path.basename(String(o.filename).replace(/\\/g, '/')), '') : '';
    const item = {
      id: crypto.randomUUID(), url: u.href, finalUrl: null, filename: given, dir: o.dir || null, dirAuto: !o.dir,
      path: null, tmpPath: null, size: -1, ranges: [], acceptRanges: false, etag: null, lastModified: null,
      state: o.startPaused ? 'paused' : 'queued', error: null, referrer: o.referrer || null, cookies: o.cookies || null,
      userAgent: o.userAgent || null, checksum: parseChecksum(o.checksum), verified: null,
      connections: Math.max(0, Math.min(MAX_CONNECTIONS, Number(o.connections) || 0)), createdAt: this.now(), completedAt: null,
      probed: false, seq: this._seq++, priority: Math.max(-5, Math.min(5, Number(o.priority) || 0)), auth, noRanges: false, restarts: 0,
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

  /** Put a download first in the queue (it starts as soon as a slot is free). */
  prioritize(id) {
    const item = this.items.get(id);
    if (!item) return;
    item.priority = 1 + Math.max(0, ...[...this.items.values()].map((i) => i.priority || 0));
    this._touch(item); this._save(); this._pump();
  }

  setPriority(id, n) {
    const item = this.items.get(id);
    if (!item) return;
    item.priority = Math.max(-5, Math.min(1000, Math.round(Number(n) || 0)));
    this._touch(item); this._save(); this._pump();
  }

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
      const u = new URL(url);
      const h = this._headers({});
      if (u.username || u.password) { h.Authorization = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64'); u.username = ''; u.password = ''; }
      const info = await this._probe(u.href, h, null);
      return { ok: true, filename: info.filename || names.filenameFromUrl(info.finalUrl), size: info.size, acceptRanges: info.acceptRanges, finalUrl: info.finalUrl };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  snapshot(item) {
    const rt = this.rt.get(item.id) || {};
    const run = this.runs.get(item.id);
    const received = item.state === 'completed' && item.size > 0 ? item.size : doneBytes(item);
    const size = item.size;
    const active = ACTIVE.has(item.state);
    const speed = active ? (rt.speed || 0) : 0;
    let host = '';
    try { host = new URL(item.url).hostname; } catch { /* ignore */ }
    return {
      id: item.id, url: item.url, host, filename: item.filename || names.filenameFromUrl(item.url), dir: item.dir, path: item.state === 'completed' ? item.path : null,
      size, received, remaining: size > 0 ? Math.max(0, size - received) : null, state: item.state, error: item.error,
      speed, avgSpeed: active || item.state === 'paused' ? (rt.avg || 0) : 0, peakSpeed: rt.peak || 0,
      eta: speed > 0 && size > 0 ? Math.ceil((size - received) / speed) : null,
      category: names.categoryFor(item.filename || item.url), createdAt: item.createdAt, completedAt: item.completedAt,
      verified: item.verified, hasChecksum: !!item.checksum, resumable: !!item.acceptRanges, priority: item.priority || 0,
      connections: run ? run.active : 0, targetConnections: run && run.target ? run.target : 0, recycled: run ? run.recycled : 0, retries: run ? run.retries : 0,
      speedHistory: active && rt.hist ? rt.hist.slice(-60) : [],
      map: item.state === 'completed' ? new Array(48).fill(1) : coverage(item.ranges, size),
    };
  }

  async flush() { clearTimeout(this._saveTimer); this._saveTimer = null; await this._write(); }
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
    const queued = [...this.items.values()].filter((i) => i.state === 'queued' && !this.runs.has(i.id))
      .sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.seq - b.seq);
    while (this.runs.size < this.settings.maxActive && queued.length) this._start(queued.shift());
  }

  _start(item) {
    const run = { ctl: new AbortController(), tctl: null, intent: null, problem: null, fh: null, active: 0, retries: 0, recycled: 0, target: 0, max: 1,
      workers: new Set(), promises: new Set(), promise: null, totalBytes: 0, lastTotal: 0, lastManage: this.now(), lastRampSpeed: 0, rampDone: false, ckptBusy: false, onIdle: null };
    this.runs.set(item.id, run);
    this.rt.set(item.id, { last: doneBytes(item), speed: 0, peak: 0, avg: 0, hist: [], runBytes: 0, runMs: 0, secBytes: 0 });
    item.state = 'probing'; item.error = null;
    this._touch(item);
    run.promise = this._run(item, run);
  }

  async _run(item, run) {
    const abortedErr = () => new Error('aborted');
    try {
      for (let pass = 0; ; pass++) {
        await this._prepare(item, run);
        item.state = 'downloading'; this._touch(item);
        await this._transfer(item, run);
        if (run.ctl.signal.aborted) throw abortedErr();
        if (run.problem) {
          const p = run.problem; run.problem = null;
          if (p.restart) {                                              // the server changed, or its resume support is unreliable
            if (pass >= 3) throw new Error('The file on the server keeps changing. Try again later.');
            await this._closeFh(run);
            await p.restart();
            continue;
          }
          throw p.error;
        }
        await this._finish(item, run);
        break;
      }
    } catch (e) {
      if (run.ctl.signal.aborted) { if (run.intent === 'paused') item.state = 'paused'; else if (run.intent === 'shutdown') item.state = 'queued'; }
      else { item.state = 'failed'; item.error = (e && e.message) || String(e); }
    } finally {
      if (run.fh) { try { await run.fh.datasync(); } catch { /* ignore */ } await this._closeFh(run); }
      item.ckpt = null;
      this.runs.delete(item.id);
      const rt = this.rt.get(item.id); if (rt) rt.speed = 0;
      if (this.items.has(item.id)) { this._touch(item); this._save(); }
      this._pump();
    }
  }

  async _closeFh(run) { if (run.fh) { try { await run.fh.close(); } catch { /* ignore */ } run.fh = null; } }

  _headers(item) {
    const h = { 'Accept-Encoding': 'identity', 'User-Agent': item.userAgent || this.settings.userAgent };
    if (item.referrer) h.Referer = item.referrer;
    if (item.cookies) h.Cookie = item.cookies;
    if (item.auth) h.Authorization = item.auth;
    return h;
  }

  /** Waiting time before retry number `attempt`: exponential, with jitter so many retries do not arrive together. */
  _backoff(attempt) {
    const exp = Math.min(15000, this.settings.retryBaseMs * 2 ** (attempt - 1));
    return Math.round(exp / 2 + Math.random() * (exp / 2));
  }

  async _withRetry(fn, signal, host) {
    const max = this.settings.autoRetry === false ? 0 : this.settings.maxRetries;
    let attempt = 0;
    for (;;) {
      try { return await fn(); } catch (err) {
        if (signal && signal.aborted) throw err;
        if (err.fatal || (err instanceof HttpError && !retryableStatus(err.status))) throw err;
        if (err instanceof HttpError && (err.status === 429 || err.status === 503) && host) this._throttleHost(host);
        attempt += 1;
        if (attempt > max) throw err;
        await sleep(this._backoff(attempt), signal);
      }
    }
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
        if (m) { size = Number(m[1]); ranges = !/^none$/i.test(h.get('accept-ranges') || ''); }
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

  _resetProgress(item) { item.ranges = []; item.error = null; item.verified = null; item.ckpt = null; }

  _changedSince(item, info) {
    return item.probed && ((item.size !== info.size) || (item.etag && info.etag && item.etag !== info.etag) ||
      (item.lastModified && info.lastModified && item.lastModified !== info.lastModified));
  }

  async _prepare(item, run) {
    await this._closeFh(run);
    const info = await this._withRetry(() => this._probe(item.url, this._headers(item), run.ctl.signal), run.ctl.signal, hostOf(item.url));
    if (this._changedSince(item, info)) this._resetProgress(item);         // never mix parts of two different files
    Object.assign(item, { finalUrl: info.finalUrl, size: info.size, acceptRanges: info.acceptRanges && info.size > 0 && !item.noRanges,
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
      this._resetProgress(item);                                          // unknown length: cannot resume, start clean
      await run.fh.truncate(0);
    }
    if (!item.acceptRanges && item.ranges.some((r) => r.pos > r.start)) this._resetProgress(item);   // cannot resume: start over
    if (!item.ranges.length) item.ranges = this._plan(item);
  }

  _plan(item) {
    const size = item.size;
    if (size === 0) return [];
    if (item.acceptRanges && size >= 2 * MIN_SEGMENT) {
      const want = Math.min(MAX_CONNECTIONS, item.connections || this.settings.connections);
      const n = Math.max(1, Math.min(want, Math.floor(size / MIN_SEGMENT)));
      const part = Math.ceil(size / n);
      const out = [];
      for (let i = 0; i < n; i++) {
        const start = i * part, end = Math.min(size - 1, start + part - 1);
        if (start <= end) out.push({ start, end, pos: start });
      }
      return out;
    }
    return [{ start: 0, end: size > 0 ? size - 1 : -1, pos: 0 }];         // one stream (end -1 = until the server stops)
  }

  // ------------------------------------------------------------------ transferring
  _stealable(item) { return item.ranges.some((x) => x.claimed && x.end >= 0 && x.end - x.pos + 1 >= STEAL_MIN); }
  _hasWork(item) { return item.ranges.some((x) => !x.claimed && !rangeDone(x)) || (item.acceptRanges && this._stealable(item)); }

  _claim(item) {
    let r = item.ranges.find((x) => !x.claimed && !rangeDone(x));
    if (!r && item.acceptRanges) {                                         // idle connection: split the biggest running part
      let victim = null, most = 0;
      for (const x of item.ranges) { const left = x.end - x.pos + 1; if (x.claimed && x.end >= 0 && left > most) { most = left; victim = x; } }
      if (victim && most >= STEAL_MIN) {
        const margin = this.settings.writeBufferKB * 1024 + MB;            // data the victim may already hold in memory: it is never split off
        const mid = victim.pos + Math.max(margin, Math.floor(most / 2));
        if (mid <= victim.end - 256 * 1024) {
          r = { start: mid, end: victim.end, pos: mid };
          victim.end = mid - 1;
          item.ranges.push(r);
        }
      }
    }
    if (r) r.claimed = true;
    return r || null;
  }

  async _transfer(item, run) {
    const tctl = new AbortController();
    run.tctl = tctl;
    const link = () => tctl.abort();
    if (run.ctl.signal.aborted) tctl.abort(); else run.ctl.signal.addEventListener('abort', link, { once: true });
    run.workers = new Set(); run.promises = new Set(); run.problem = null; run.totalBytes = 0; run.lastTotal = 0; run.lastManage = this.now(); run.lastRampSpeed = 0;
    const left = item.size > 0 ? item.size - doneBytes(item) : 0;
    run.max = item.acceptRanges ? Math.max(1, Math.min(MAX_CONNECTIONS, item.connections || this.settings.connections, Math.floor(left / MIN_SEGMENT) || 1)) : 1;
    run.target = this.settings.adaptive ? Math.min(run.max, 4) : run.max;
    run.rampDone = !this.settings.adaptive || run.target >= run.max;
    const idle = new Promise((resolve) => { run.onIdle = resolve; });
    const manage = setInterval(() => this._manage(item, run), this.settings.adaptIntervalMs);
    const ckpt = setInterval(() => this._checkpoint(item, run), this.settings.checkpointMs);
    if (manage.unref) manage.unref();
    if (ckpt.unref) ckpt.unref();
    this._fill(item, run);
    try { await idle; await Promise.all([...run.promises]); }
    finally { clearInterval(manage); clearInterval(ckpt); run.ctl.signal.removeEventListener('abort', link); }
    for (const r of item.ranges) delete r.claimed;
  }

  _fill(item, run) {
    const sig = run.tctl.signal;
    while (!sig.aborted && !run.problem && run.workers.size < run.target && this._hasWork(item)) this._spawn(item, run);
    if (run.workers.size === 0 && run.onIdle && (sig.aborted || run.problem || !this._hasWork(item))) run.onIdle();
  }

  _spawn(item, run) {
    const w = { range: null, bytes: 0, last: 0, speed: 0, born: this.now(), slow: 0, reqCtl: null, recycle: false };
    run.workers.add(w);
    const p = this._workerLoop(item, run, w).catch((e) => this._fail(run, e)).finally(() => { run.workers.delete(w); run.promises.delete(p); this._fill(item, run); });
    run.promises.add(p);
  }

  _fail(run, e) {
    if (run.tctl.signal.aborted || run.problem) return;
    run.problem = e && e.restart ? { restart: e.restart } : { error: e };
    run.tctl.abort();
  }

  async _workerLoop(item, run, w) {
    for (;;) {
      if (run.tctl.signal.aborted) return;
      const r = this._claim(item);
      if (!r) return;
      w.range = r;
      try { await this._fetchRange(item, r, run, w); } finally { r.claimed = false; w.range = null; }
    }
  }

  async _acquire(host, signal) {
    const g1 = await this.gate.acquire(signal);
    try { const g2 = await this._hostGate(host).acquire(signal); return () => { g2(); g1(); }; } catch (e) { g1(); throw e; }
  }

  _hostGate(host) {
    let g = this.hostGates.get(host);
    if (!g) { g = new Gate(this.settings.perHostMax); g.lastThrottle = 0; this.hostGates.set(host, g); }
    return g;
  }

  /** The server pushed back (429/503): use fewer connections to it for a while, then creep back up. */
  _throttleHost(host) {
    const g = this._hostGate(host);
    g.setLimit(Math.max(1, Math.floor(g.limit / 2)));
    g.lastThrottle = this.now();
  }

  _problem(kind, item, run) {
    const e = new Error(kind === 'changed' ? 'The file on the server changed' : 'The server does not handle partial downloads correctly');
    e.restart = async () => {
      if (kind === 'ignored') {                                            // a plain 200 to a ranged request: file changed, or ranges not honoured?
        const info = await this._probe(item.url, this._headers(item), run.ctl.signal);
        if (this._changedSince(item, info)) { item.restarts = (item.restarts || 0) + 1; this._resetProgress(item); return; }
        item.noRanges = true;
      } else if (kind === 'broken') {
        item.noRanges = true;
      } else {
        item.restarts = (item.restarts || 0) + 1;
      }
      this._resetProgress(item);
    };
    return e;
  }

  async _fetchRange(item, r, run, w) {
    const sig = run.tctl.signal;
    const host = hostOf(item.finalUrl || item.url);
    const maxRetries = this.settings.autoRetry === false ? 0 : this.settings.maxRetries;
    let attempt = 0;
    for (;;) {
      if (r.end >= 0 && r.pos > r.end) return;
      const before = r.pos;
      const reqCtl = new AbortController();
      w.reqCtl = reqCtl; w.born = this.now();
      const onAbort = () => reqCtl.abort();
      sig.addEventListener('abort', onAbort, { once: true });
      let res = null, release = null, counted = false;
      try {
        release = await this._acquire(host, sig);
        run.active += 1; counted = true;
        const headers = this._headers(item);
        const ranged = item.acceptRanges;
        if (!ranged) r.pos = r.start;                                      // no resume support: every try starts from the top
        else { headers.Range = `bytes=${r.pos}-${r.end >= 0 ? r.end : ''}`; if (item.etag && !/^W\//.test(item.etag)) headers['If-Range'] = item.etag; }
        res = await this.http.request(item.finalUrl || item.url, { headers, signal: reqCtl.signal });
        if (ranged) {
          if (res.status === 206) {
            const cr = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/.exec(res.headers.get('content-range') || '');
            if (!cr || Number(cr[1]) !== r.pos) throw this._problem('broken', item, run);
            if (cr[3] !== '*' && Number(cr[3]) !== item.size) throw this._problem('changed', item, run);
            const tag = res.headers.get('etag');
            if (tag && item.etag && tag !== item.etag) throw this._problem('changed', item, run);
          } else if (res.status === 200) {
            throw this._problem('ignored', item, run);
          } else throw new HttpError(res.status);
        } else if (res.status !== 200) throw new HttpError(res.status);
        await this._pipe(item, r, res, run, w, reqCtl);
        return;
      } catch (e) {
        if (sig.aborted) throw e;
        if (w.recycle) { w.recycle = false; run.recycled += 1; continue; }  // a slow connection was replaced on purpose
        if (e.restart || e.fatal || (e instanceof HttpError && !retryableStatus(e.status))) throw e;
        if (e instanceof HttpError && (e.status === 429 || e.status === 503)) {
          this._throttleHost(host);
          run.target = Math.max(1, Math.floor(run.target / 2)); run.rampDone = true;
        }
        if (r.pos > before) attempt = 0;                                   // it made progress, so the counter starts over
        attempt += 1; run.retries += 1;
        if (attempt > maxRetries || run.retries > this.settings.maxTotalRetries) {
          throw e instanceof HttpError ? e : new Error(`The connection kept failing (${(e.cause && e.cause.code) || e.message})`);
        }
        let wait = this._backoff(attempt);
        const ra = res ? Number(res.headers.get('retry-after')) : 0;
        if (ra > 0) wait = Math.min(30000, ra * 1000 + Math.round(Math.random() * 250));
        await sleep(wait, sig);
      } finally {
        sig.removeEventListener('abort', onAbort);
        if (res) res.close();
        if (counted) run.active -= 1;
        if (release) release();
      }
    }
  }

  async _pipe(item, r, res, run, w, reqCtl) {
    const sig = run.tctl.signal;
    const cap = Math.max(16, this.settings.writeBufferKB) * 1024;
    const buf = Buffer.allocUnsafe(cap);                                   // one small buffer per connection: data is written in big blocks, not network-sized crumbs
    let fill = 0, stall;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => reqCtl.abort(), this.settings.stallMs); };
    const flush = async () => {
      if (!fill) return;
      let n = fill; fill = 0;
      if (r.end >= 0) n = Math.min(n, Math.max(0, r.end - r.pos + 1));    // never write past our own part
      if (n > 0) { await run.fh.write(buf, 0, n, r.pos); r.pos += n; }
    };
    try {
      arm();
      for await (const chunk of res.body) {
        arm();
        if (sig.aborted) throw new Error('aborted');
        let data = chunk;
        if (r.end >= 0) {
          const room = r.end - r.pos - fill + 1;
          if (room <= 0) break;
          if (data.length > room) data = data.subarray(0, room);
        }
        await this.limiter.take(data.length, sig);
        if (sig.aborted) throw new Error('aborted');
        let off = 0;
        while (off < data.length) {
          const n = Math.min(cap - fill, data.length - off);
          buf.set(data.subarray(off, off + n), fill);
          fill += n; off += n;
          if (fill === cap) await flush();
        }
        w.bytes += data.length; run.totalBytes += data.length;
        if (r.end >= 0 && r.pos + fill > r.end) break;
      }
    } finally {
      clearTimeout(stall);
      await flush();                                                        // data that arrived is kept even if the connection broke
    }
    if (r.end < 0) { r.end = r.pos - 1; item.size = r.pos; }               // length was unknown: now we know
    else if (r.pos <= r.end) throw new Error('The connection closed early');
  }

  /** Runs about once a second while downloading: adds connections while it helps, replaces very slow ones. */
  _manage(item, run) {
    const sig = run.tctl && run.tctl.signal;
    if (!sig || sig.aborted) return;
    const t = this.now();
    const dt = Math.max(0.05, (t - run.lastManage) / 1000);
    run.lastManage = t;
    const total = (run.totalBytes - run.lastTotal) / dt;
    run.lastTotal = run.totalBytes;
    const live = [...run.workers].filter((w) => w.range);
    for (const w of live) { const inst = (w.bytes - w.last) / dt; w.last = w.bytes; w.speed = w.speed ? w.speed * 0.5 + inst * 0.5 : inst; }
    if (this.settings.adaptive && !run.rampDone && run.target < run.max) {
      const limit = this.limiter.rate;
      if (limit && total >= limit * 0.9) run.rampDone = true;              // the bandwidth limit is the bottleneck: more connections cannot help
      else if (run.lastRampSpeed > 0 && total < run.lastRampSpeed * 1.06) run.rampDone = true;   // the last addition did not help: stop growing
      else if (this._hasWork(item)) { run.lastRampSpeed = Math.max(total, 1); run.target = Math.min(run.max, run.target * 2); this._fill(item, run); }   // double while it keeps helping
    }
    if (this.settings.adaptive && live.length >= 3) {
      const sorted = live.map((w) => w.speed).sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      for (const w of live) {
        if (t - w.born < this.settings.slowAfterMs || median < 100 * 1024) { w.slow = 0; continue; }
        if (w.speed < median * 0.2) {
          w.slow += 1;
          if (w.slow >= 2) { w.slow = 0; w.recycle = true; if (w.reqCtl) w.reqCtl.abort(); }   // drop it and reconnect: its unfinished part is kept
        } else w.slow = 0;
      }
    }
  }

  /** Save progress only after the data itself is flushed to disk, so a crash can never leave state ahead of data. */
  async _checkpoint(item, run) {
    if (run.ckptBusy || !run.fh) return;
    run.ckptBusy = true;
    try {
      const snap = item.ranges.map(({ start, end, pos }) => ({ start, end, pos }));
      await run.fh.datasync();
      item.ckpt = snap;
      this._save();
    } catch { /* try again next time */ } finally { run.ckptBusy = false; }
  }

  async _finish(item, run) {
    if (!item.ranges.every(rangeDone)) throw new Error('The download is incomplete');
    if (item.size >= 0 && doneBytes(item) !== item.size) throw new Error('The downloaded size does not match the file size');
    try { await run.fh.datasync(); } catch { /* ignore */ }
    await this._closeFh(run);
    const st = await this.fs.promises.stat(item.tmpPath);
    if (item.size >= 0 && st.size !== item.size) throw new Error('The file on disk has the wrong size');
    if (item.checksum) {                                                   // verify BEFORE the file gets its final name
      item.state = 'verifying'; this._touch(item);
      const got = await this._hash(item.tmpPath, item.checksum.algo, run.ctl.signal);
      if (got !== item.checksum.hex) {
        item.verified = false;
        try { await this.fs.promises.unlink(item.tmpPath); } catch { /* ignore */ }
        this._resetProgress(item); item.verified = false; item.path = null; item.tmpPath = null;
        throw new Error('The file is damaged: its checksum does not match. It was not kept. Try again.');
      }
      item.verified = true;
    }
    let target = item.path;
    if (this.fs.existsSync(target)) target = names.uniquePath(item.dir, path.basename(item.path), (p) => this.fs.existsSync(p));
    await this.fs.promises.rename(item.tmpPath, target);
    item.path = target; item.filename = path.basename(target); item.tmpPath = null;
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
    this._tickN += 1;
    const t = this.now();
    for (const g of this.hostGates.values()) {                             // servers that pushed back get their connections back slowly
      if (g.limit < this.settings.perHostMax && t - g.lastThrottle > 20000) { g.setLimit(g.limit + 1); g.lastThrottle = t; }
    }
    for (const item of this.items.values()) {
      if (!ACTIVE.has(item.state)) continue;
      const got = doneBytes(item);
      const rt = this.rt.get(item.id) || { last: got, speed: 0, peak: 0, avg: 0, hist: [], runBytes: 0, runMs: 0, secBytes: 0 };
      const delta = Math.max(0, got - rt.last);
      rt.last = got;
      rt.speed = rt.speed ? rt.speed * 0.6 + delta * 2 * 0.4 : delta * 2;
      if (item.state === 'downloading') { rt.runBytes += delta; rt.runMs += 500; rt.secBytes += delta; }
      if (this._tickN % 2 === 0) {                                        // once a second: history for the graph, and the peak
        rt.hist.push(rt.secBytes); if (rt.hist.length > 90) rt.hist.shift();
        if (rt.runMs >= 1000) rt.peak = Math.max(rt.peak, rt.secBytes);
        rt.secBytes = 0;
      }
      rt.avg = rt.runMs > 0 ? rt.runBytes / (rt.runMs / 1000) : 0;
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
      const ranges = i.ckpt || i.ranges;                                   // while running: the last position that is known to be on disk
      for (const k of SAVE_KEYS) o[k] = k === 'ranges' ? ranges.map(({ start, end, pos }) => ({ start, end, pos })) : i[k];
      return o;
    });
    const dir = path.dirname(this.stateFile);
    await this.fs.promises.mkdir(dir, { recursive: true });
    const tmp = this.stateFile + '.tmp';
    await this.fs.promises.writeFile(tmp, JSON.stringify({ version: 2, items }));
    await this.fs.promises.rename(tmp, this.stateFile);
  }
}

module.exports = { Engine, HttpError, Gate, coverage, parseChecksum, MB };
