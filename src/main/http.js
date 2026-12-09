'use strict';
// The only place that talks to the network. Easy to swap out in tests.
async function request(url, { headers = {}, signal, method = 'GET' } = {}) {
  const ctl = new AbortController();
  if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', () => ctl.abort(), { once: true }); }
  const res = await fetch(url, { method, headers, signal: ctl.signal, redirect: 'follow' });
  return { status: res.status, url: res.url, headers: res.headers, body: res.body, close: () => ctl.abort() };
}
module.exports = { request };
