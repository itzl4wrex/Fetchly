'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createApiServer, isExtensionOrigin, tokenOk } = require('../src/main/server');

const TOKEN = 'a'.repeat(32);
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

async function start(over = {}) {
  const added = [];
  const api = createApiServer({ getToken: () => TOKEN, version: '9.9', onAdd: over.onAdd || ((d) => { added.push(d); return { id: 'id-' + added.length }; }) });
  const port = await api.listen(0);
  const call = (method, path, { headers = {}, body, host } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: host || `127.0.0.1:${port}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: t ? JSON.parse(t) : null }));
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  return { api, port, added, call };
}

test('who counts as an extension, and token comparison', () => {
  assert.equal(isExtensionOrigin(EXT), true); assert.equal(isExtensionOrigin('moz-extension://12345678-aaaa'), true);
  for (const o of ['https://evil.example', 'http://localhost:3000', 'null', 'chrome-extension://', 'chrome-extension://x/evil', '', undefined]) assert.equal(isExtensionOrigin(o), false, String(o));
  assert.equal(tokenOk(TOKEN, TOKEN), true); assert.equal(tokenOk('b'.repeat(32), TOKEN), false); assert.equal(tokenOk('', TOKEN), false); assert.equal(tokenOk(undefined, ''), false); assert.equal(tokenOk('short', TOKEN), false);
});

test('ping: the extension can see the app is running, and whether it is paired', async () => {
  const t = await start();
  let r = await t.call('GET', '/api/ping', { headers: { Origin: EXT } });
  assert.equal(r.status, 200); assert.deepEqual(r.json, { ok: true, app: 'Fetchly', version: '9.9', paired: false });
  assert.equal(r.headers['access-control-allow-origin'], EXT);
  r = await t.call('GET', '/api/ping', { headers: { Origin: EXT, 'X-Fetchly-Token': TOKEN } }); assert.equal(r.json.paired, true);
  r = await t.call('GET', '/api/ping', { headers: { 'X-Fetchly-Token': 'wrong' } }); assert.equal(r.json.paired, false);
  assert.equal((await t.call('GET', '/api/nothing')).status, 404);
  t.api.close();
});

test('web pages can never use it, even with the right token', async () => {
  const t = await start();
  for (const origin of ['https://evil.example', 'http://localhost:5173', 'null']) {
    const a = await t.call('GET', '/api/ping', { headers: { Origin: origin } }); assert.equal(a.status, 403, origin);
    assert.equal(a.headers['access-control-allow-origin'], undefined);
    const b = await t.call('POST', '/api/add', { headers: { Origin: origin, 'X-Fetchly-Token': TOKEN }, body: { url: 'https://x.test/a.zip' } }); assert.equal(b.status, 403, origin);
    assert.equal((await t.call('OPTIONS', '/api/add', { headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } })).status, 403);
  }
  const rebind = await t.call('GET', '/api/ping', { host: `evil.example:${t.port}` }); assert.equal(rebind.status, 403);      // DNS rebinding trick
  assert.equal((await t.call('GET', '/api/ping', { host: 'localhost:' + t.port })).status, 200);
  assert.equal(t.added.length, 0);
  t.api.close();
});

test('browser preflight is answered for the extension only', async () => {
  const t = await start();
  const r = await t.call('OPTIONS', '/api/add', { headers: { Origin: EXT, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-fetchly-token' } });
  assert.equal(r.status, 204);
  assert.match(r.headers['access-control-allow-headers'], /X-Fetchly-Token/); assert.match(r.headers['access-control-allow-methods'], /POST/);
  t.api.close();
});

test('adding a download: token required, input cleaned, errors explained', async () => {
  const t = await start();
  const body = { url: 'https://cdn.example/a.zip', filename: 'a.zip', referrer: 'https://site.example/', cookies: 'k=v', userAgent: 'UA/1', size: 1234, startPaused: true, evil: '<script>', url2: 'ignored' };
  assert.equal((await t.call('POST', '/api/add', { headers: { Origin: EXT }, body })).status, 401);
  assert.equal((await t.call('POST', '/api/add', { headers: { Origin: EXT, 'X-Fetchly-Token': 'b'.repeat(32) }, body })).status, 401);
  const ok = await t.call('POST', '/api/add', { headers: { Origin: EXT, 'X-Fetchly-Token': TOKEN }, body });
  assert.deepEqual([ok.status, ok.json.ok, ok.json.id], [200, true, 'id-1']);
  assert.deepEqual(t.added[0], { url: 'https://cdn.example/a.zip', filename: 'a.zip', referrer: 'https://site.example/', cookies: 'k=v', userAgent: 'UA/1', size: 1234, startPaused: true });   // unknown fields dropped
  const H = { Origin: EXT, 'X-Fetchly-Token': TOKEN };
  assert.equal((await t.call('POST', '/api/add', { headers: H, body: '{not json' })).status, 400);
  assert.equal((await t.call('POST', '/api/add', { headers: H, body: { filename: 'x' } })).status, 400);
  assert.equal((await t.call('POST', '/api/add', { headers: H, body: { url: 'x'.repeat(5000) } })).status, 400);                 // too long counts as missing
  assert.equal((await t.call('POST', '/api/add', { headers: H, body: { url: 'u', size: 'big', startPaused: 'yes' } })).status, 200);
  assert.deepEqual([t.added[1].size, t.added[1].startPaused], [null, false]);
  assert.equal((await t.call('GET', '/api/add', { headers: H })).status, 405);
  t.api.close();
});

test('size limit and engine errors', async () => {
  const t = await start({ onAdd: () => { throw new Error('This is not a valid link'); } });
  const H = { Origin: EXT, 'X-Fetchly-Token': TOKEN };
  const r = await t.call('POST', '/api/add', { headers: H, body: { url: 'nope' } });
  assert.deepEqual([r.status, r.json.error], [422, 'This is not a valid link']);
  const big = await t.call('POST', '/api/add', { headers: H, body: JSON.stringify({ url: 'https://x.test/a.zip', cookies: 'c'.repeat(70000) }) }).catch((e) => ({ status: 'reset', e }));
  assert.ok(big.status === 413 || big.status === 'reset', String(big.status));
  t.api.close();
});

test('it picks the next free port when the usual one is taken', async () => {
  const blocker = http.createServer(); await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busy = blocker.address().port;
  const api = createApiServer({ getToken: () => TOKEN, onAdd: () => ({ id: '1' }) });
  const port = await api.listen(busy);
  assert.ok(port > busy && port <= busy + 20);
  api.close(); blocker.close();
});
