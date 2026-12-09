'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../src/renderer/logic.js');

test('sizes, speeds and times', async () => {
  const L = await load();
  assert.deepEqual([null, -1, 0, 512, 1536, 5 * 1048576, 250 * 1048576, 3 * 1073741824].map(L.formatSize), ['—', '—', '0 B', '512 B', '1.50 KB', '5.00 MB', '250 MB', '3.00 GB']);
  assert.deepEqual([0, 2048].map(L.formatSpeed), ['', '2.00 KB/s']);
  assert.deepEqual([null, 4, 95, 3600, 5400].map(L.formatEta), ['', '4 s', '2 min', '1 h', '1 h 30 min']);
  assert.equal(L.relTime(Date.now() - 400000), '7 min ago'); assert.equal(L.relTime(null), '');
});

test('status lines and progress', async () => {
  const L = await load();
  const base = { size: 1000, received: 250, speed: 100, eta: 7, state: 'downloading', error: null };
  assert.equal(L.statusText(base), '250 B of 1000 B · 100 B/s · 7 s left');
  assert.equal(L.statusText({ ...base, size: -1, speed: 0, eta: null }), '250 B of ?');
  assert.equal(L.statusText({ ...base, state: 'paused' }), 'Paused · 25%'); assert.equal(L.statusText({ ...base, state: 'failed', error: 'HTTP 403' }), 'HTTP 403');
  assert.match(L.statusText({ ...base, state: 'completed', completedAt: Date.now(), verified: false }), /DOES NOT MATCH/); assert.match(L.statusText({ ...base, state: 'completed', completedAt: Date.now(), verified: true }), /verified/);
  assert.deepEqual([base, { ...base, state: 'completed' }, { ...base, size: -1 }].map(L.percent), [25, 100, 0]);
});

test('filters, search, link finding', async () => {
  const L = await load();
  const items = [{ id: 1, state: 'downloading', filename: 'Ubuntu.iso', host: 'releases.ubuntu.com' }, { id: 2, state: 'completed', filename: 'a.pdf', host: 'docs.example.org' }, { id: 3, state: 'failed', filename: 'b.exe', host: 'cdn.x' }, { id: 4, state: 'paused', filename: 'c.zip', host: 'cdn.x' }];
  assert.deepEqual(L.countFilters(items), { all: 4, active: 2, completed: 1, failed: 1 });
  assert.deepEqual(L.filterItems(items, { filter: 'active' }).map((i) => i.id), [1, 4]);
  assert.deepEqual(L.filterItems(items, { query: 'CDN.x zip' }).map((i) => i.id), [4]);
  assert.deepEqual(L.parseLinks('see https://a.test/x.zip, and (https://b.test/y.iso). Also https://a.test/x.zip plus ftp://no and www.nolink.com'), ['https://a.test/x.zip', 'https://b.test/y.iso']);
  assert.deepEqual(L.parseLinks(null), []); assert.equal(L.extLabel('movie.MKV'), 'MKV'); assert.equal(L.extLabel('noext'), '•');
});

test('speed graph path', async () => {
  const L = await load();
  const p = L.sparkPath([0, 5, 10, 5], 30, 12);
  assert.equal(p.peak, 10); assert.equal(p.line, 'M0 11 L10 6.5 L20 2 L30 6.5'.replace('6.5', '6.5'));
  assert.ok(p.area.endsWith('L30 12 L0 12 Z')); assert.match(L.sparkPath([]).line, /^M0 /);
});
