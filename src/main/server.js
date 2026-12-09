'use strict';
// The small local web address the browser extension talks to. It only listens on this PC, needs the secret
// pairing token, and refuses any request that comes from a normal web page.
const http = require('http');
const crypto = require('crypto');

const MAX_BODY = 64 * 1024;
const isExtensionOrigin = (o) => /^(chrome|moz|edge)-extension:\/\/[a-z0-9-]+$/i.test(o || '');

function tokenOk(given, expected) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(expected || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function createApiServer({ getToken, onAdd, version = '1.0.0' }) {
  let port = 0;
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    const send = (status, body) => {
      const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      if (isExtensionOrigin(origin)) {
        h['Access-Control-Allow-Origin'] = origin;
        h['Access-Control-Allow-Headers'] = 'Content-Type, X-Fetchly-Token';
        h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        h.Vary = 'Origin';
      }
      res.writeHead(status, h);
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, { ok: false, error: 'bad host' });     // DNS rebinding
    if (origin && !isExtensionOrigin(origin)) return send(403, { ok: false, error: 'web pages are not allowed' });
    if (req.method === 'OPTIONS') return send(204);
    const url = new URL(req.url, 'http://x');
    const authed = tokenOk(req.headers['x-fetchly-token'], getToken());

    if (req.method === 'GET' && url.pathname === '/api/ping') return send(200, { ok: true, app: 'Fetchly', version, paired: authed });
    if (url.pathname === '/api/add') {
      if (req.method !== 'POST') return send(405, { ok: false });
      if (!authed) return send(401, { ok: false, error: 'not paired' });
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { send(413, { ok: false, error: 'too large' }); req.destroy(); } else chunks.push(c);
      });
      req.on('end', () => {
        if (res.writableEnded) return;
        let d;
        try { d = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { ok: false, error: 'bad json' }); }
        const s = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');
        const clean = {
          url: s(d.url, 4096), filename: s(d.filename, 255), referrer: s(d.referrer, 2048), cookies: s(d.cookies, 16384),
          userAgent: s(d.userAgent, 512), size: Number.isFinite(d.size) && d.size > 0 ? d.size : null, startPaused: d.startPaused === true,
        };
        if (!clean.url) return send(400, { ok: false, error: 'missing url' });
        try { send(200, { ok: true, id: onAdd(clean).id }); } catch (e) { send(422, { ok: false, error: e.message }); }
      });
      return undefined;
    }
    return send(404, { ok: false });
  });

  return {
    server,
    /** Starts on `preferred`, or the next free port. Resolves with the port used. */
    listen(preferred) {
      return new Promise((resolve, reject) => {
        let p = preferred, tries = 0;
        const attempt = () => {
          server.once('error', (e) => { if (e.code === 'EADDRINUSE' && tries++ < 20) { p += 1; attempt(); } else reject(e); });
          server.listen(p, '127.0.0.1', () => { port = server.address().port; resolve(port); });
        };
        attempt();
      });
    },
    close() { server.closeAllConnections(); server.close(); },
  };
}

module.exports = { createApiServer, isExtensionOrigin, tokenOk };
