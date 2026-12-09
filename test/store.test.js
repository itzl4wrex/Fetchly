'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, pairingCode } = require('../src/main/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fetchly-s-'));

test('settings: defaults, a private token that stays the same, validation', () => {
  const dir = tmp();
  const s = createStore(dir, fs, { baseDir: 'C:\\Users\\Bob\\Downloads\\Fetchly' });
  const a = s.get();
  assert.match(a.token, /^[0-9a-f]{32}$/);
  assert.equal(a.baseDir, 'C:\\Users\\Bob\\Downloads\\Fetchly'); assert.equal(a.maxActive, 3); assert.equal(a.connections, 8);
  assert.deepEqual([a.adaptive, a.autoResume, a.autoRetry, a.maxRetries], [true, true, true, 6]);       // the defaults you asked for
  s.set({ adaptive: false, maxRetries: 99 }); assert.deepEqual([s.get().adaptive, s.get().maxRetries], [false, 6]); s.set({ adaptive: true });
  assert.equal(createStore(dir, fs).get().token, a.token);                          // same secret after a restart
  s.set({ maxActive: 5, connections: 16, speedLimitKB: 2048, theme: 'dark', accent: '#14b8a6', clipboard: false });
  s.set({ maxActive: 99, connections: 0, speedLimitKB: -5, theme: 'neon', accent: 'red', clipboard: 'yes', baseDir: 'x'.repeat(500) });   // nonsense is ignored
  const b = createStore(dir, fs).get();
  assert.deepEqual([b.maxActive, b.connections, b.speedLimitKB, b.theme, b.accent, b.clipboard], [5, 16, 2048, 'dark', '#14b8a6', false]);
  assert.equal(b.baseDir.length < 260, true);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);                           // no temp file left over
  fs.writeFileSync(path.join(dir, 'settings.json'), 'garbage');
  assert.match(createStore(dir, fs).get().token, /^[0-9a-f]{32}$/);                   // a damaged file does not break the app
});

test('pairing: new secret on request, code format', () => {
  const s = createStore(tmp(), fs);
  const t1 = s.get().token, t2 = s.regenerateToken().token;
  assert.notEqual(t1, t2); assert.equal(s.get().token, t2);
  assert.equal(pairingCode(47821, t2), `FTCH-47821-${t2}`);
  assert.equal(s.setPort(47825).port, 47825);
});
