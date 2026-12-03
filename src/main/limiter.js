'use strict';
// One shared speed limit for every download (bytes per second, 0 = unlimited).
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    if (signal) { if (signal.aborted) done(); else signal.addEventListener('abort', done); }
  });
}

class Limiter {
  constructor(rate = 0, now = () => Date.now()) {
    this.rate = rate; this.now = now; this.tokens = rate; this.last = now();
  }
  setRate(rate) { this.rate = Math.max(0, Number(rate) || 0); this.tokens = Math.min(this.tokens, this.rate); this.last = this.now(); }
  async take(n, signal) {
    if (!this.rate) return;
    const t = this.now();
    this.tokens = Math.min(this.rate, this.tokens + ((t - this.last) / 1000) * this.rate);   // refill, at most 1 second of burst
    this.last = t;
    this.tokens -= n;
    if (this.tokens < 0) await sleep((-this.tokens / this.rate) * 1000, signal);
  }
}

module.exports = { Limiter, sleep };
