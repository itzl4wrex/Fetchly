'use strict';
// Measures the real engine against a local server with controlled limits. Run: node test/bench.js
const path = require('path');
const { Engine } = require('../src/main/engine');
const http = require('../src/main/http');
const { startServer, content, tmpDir, waitFor } = require('./helpers');
const MB = 1048576;

async function run(label, file, settings) {
  const srv = await startServer({ '/f.bin': { ...file, etag: '"b"' } });
  const dir = tmpDir();
  const e = new Engine({ http, stateFile: path.join(dir, 's.json'), settings: { baseDir: dir, sortFolders: false, ...settings } });
  const cpu0 = process.cpuUsage(); const t0 = process.hrtime.bigint();
  const s = e.add({ url: srv.base + '/f.bin' });
  await waitFor(() => ['completed', 'failed'].includes(e.get(s.id).state), 120000, 25);
  const secs = Number(process.hrtime.bigint() - t0) / 1e9; const cpu = process.cpuUsage(cpu0);
  const ok = e.get(s.id).state === 'completed';
  const row = { label, secs, mbps: file.data.length / MB / secs, conns: srv.stats['/f.bin'].maxConc, cpu: (cpu.user + cpu.system) / 1e6, rss: process.memoryUsage().rss / MB, ok };
  e.stop(); srv.close();
  return row;
}
const fmt = (r) => `${r.label.padEnd(34)} ${r.secs.toFixed(2).padStart(6)} s  ${r.mbps.toFixed(1).padStart(6)} MB/s  max conns ${String(r.conns).padStart(2)}  cpu ${r.cpu.toFixed(2)} s  rss ${r.rss.toFixed(0)} MB${r.ok ? '' : '  FAILED'}`;

(async () => {
  const out = [];
  const log = (s) => { console.log(s); out.push(s); };
  const data = content(48 * MB, 1);
  log('Local test server, 48 MB file. Numbers are measured on THIS machine against a simulated server, not the internet.\n');
  log('A) server limits every connection to 6 MB/s (typical for servers/CDNs that throttle per connection)');
  for (const n of [1, 2, 4, 8, 16]) log('   ' + fmt(await run(`${n} connection${n > 1 ? 's' : ' '} (fixed)`, { data, bps: 6 * MB }, { connections: n, adaptive: false })));
  log('   ' + fmt(await run('adaptive, up to 16', { data, bps: 6 * MB }, { connections: 16, adaptive: true, adaptIntervalMs: 500 })));
  log('\nB) server shares one 24 MB/s limit between all connections (more connections cannot help)');
  for (const n of [1, 4, 16]) log('   ' + fmt(await run(`${n} connection${n > 1 ? 's' : ' '} (fixed)`, { data, totalBps: 24 * MB }, { connections: n, adaptive: false })));
  log('   ' + fmt(await run('adaptive, up to 16', { data, totalBps: 24 * MB }, { connections: 16, adaptive: true, adaptIntervalMs: 500 })));
  log('\nC) no server limit at all, 256 MB file (shows the engine\'s own overhead; includes the test server\'s CPU)');
  const big = content(256 * MB, 2);
  for (const n of [1, 8]) log('   ' + fmt(await run(`${n} connection${n > 1 ? 's' : ' '} (fixed)`, { data: big }, { connections: n, adaptive: false })));
  require('fs').writeFileSync(path.join(__dirname, '..', 'BENCHMARK.txt'), out.join('\n') + '\n');
})();
