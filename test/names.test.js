'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const N = require('../src/main/names');

test('unsafe names become safe ones', () => {
  assert.equal(N.sanitizeFilename('..\\..\\Windows\\evil.exe'), 'evil.exe');
  assert.equal(N.sanitizeFilename('../../etc/passwd'), 'passwd'); assert.equal(N.sanitizeFilename('folder/'), 'download');
  assert.equal(N.sanitizeFilename('CON'), '_CON'); assert.equal(N.sanitizeFilename('nul.txt'), '_nul.txt'); assert.equal(N.sanitizeFilename('COM1'), '_COM1');
  assert.equal(N.sanitizeFilename('a<b>c:d"e|f?g*h.txt'), 'a_b_c_d_e_f_g_h.txt');
  assert.equal(N.sanitizeFilename('  ...  '), 'download'); assert.equal(N.sanitizeFilename(''), 'download'); assert.equal(N.sanitizeFilename(null), 'download');
  assert.equal(N.sanitizeFilename('name.txt.'), 'name.txt'); assert.equal(N.sanitizeFilename('bad\u0000name\u001f.zip'), 'badname.zip');
  const long = N.sanitizeFilename('x'.repeat(400) + '.mp4'); assert.ok(long.length <= 180 && long.endsWith('.mp4'));
});

test('names from headers and links', () => {
  assert.equal(N.filenameFromContentDisposition('attachment; filename="report 2024.pdf"'), 'report 2024.pdf');
  assert.equal(N.filenameFromContentDisposition("attachment; filename*=UTF-8''na%C3%AFve%20caf%C3%A9.txt"), 'naïve café.txt');
  assert.equal(N.filenameFromContentDisposition("attachment; filename=\"fallback.txt\"; filename*=UTF-8''better%20name.txt"), 'better name.txt');   // the modern form wins
  assert.equal(N.filenameFromContentDisposition('attachment; filename=plain.zip'), 'plain.zip');
  assert.equal(N.filenameFromContentDisposition(Buffer.from('attachment; filename="café.txt"', 'utf8').toString('latin1')), 'café.txt');     // UTF-8 read as latin1 is repaired
  assert.equal(N.filenameFromContentDisposition('inline'), null); assert.equal(N.filenameFromContentDisposition(''), null);
  assert.equal(N.filenameFromUrl('https://x.example/files/My%20File.zip?token=1#a'), 'My File.zip');
  assert.equal(N.filenameFromUrl('https://x.example/'), 'x.example'); assert.equal(N.filenameFromUrl('%%%'), 'download');
});

test('free file names, folders by type, clipboard link detection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchly-n-'));
  assert.equal(N.uniquePath(dir, 'a.zip'), path.join(dir, 'a.zip'));
  fs.writeFileSync(path.join(dir, 'a.zip'), 'x'); assert.equal(N.uniquePath(dir, 'a.zip'), path.join(dir, 'a (1).zip'));
  fs.writeFileSync(path.join(dir, 'a (1).zip.fetchly'), 'x'); assert.equal(N.uniquePath(dir, 'a.zip'), path.join(dir, 'a (2).zip'));   // unfinished downloads count too
  assert.deepEqual(['x.MP4', 'y.pdf', 'z.7z', 'setup.exe', 'pic.JPG', 'song.mp3', 'weird.xyz', 'noext'].map(N.categoryFor), ['Videos', 'Documents', 'Archives', 'Programs', 'Images', 'Music', 'Other', 'Other']);
  for (const ok of ['https://cdn.example/a/file.zip', 'http://x.test/movie.MKV?x=1']) assert.equal(N.looksLikeFileUrl(ok), true, ok);
  for (const bad of ['https://example.com/page', 'https://example.com/', 'ftp://x/y.zip', 'file:///C:/a.zip', 'two words.zip', 'hello', '', null, 'https://x.test/' + 'a'.repeat(3000) + '.zip']) assert.equal(N.looksLikeFileUrl(bad), false, String(bad).slice(0, 40));
});
