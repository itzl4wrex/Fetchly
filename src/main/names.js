'use strict';
// File names, categories and link detection.
const fs = require('fs');
const path = require('path');

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** A name that is safe to create on Windows: no folders, no illegal characters, no reserved names. */
function sanitizeFilename(name, fallback = 'download') {
  let s = String(name == null ? '' : name).replace(/\\/g, '/').split('/').pop();      // keep only the last part, like a browser does
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"/\\|?*]/g, '_');
  s = s.replace(/^[\s.]+|[\s.]+$/g, '');
  if (!s) return fallback;
  if (RESERVED.test(s)) s = '_' + s;
  if (s.length > 180) {
    const ext = path.extname(s).slice(0, 20);
    s = s.slice(0, 180 - ext.length) + ext;
  }
  return s;
}

function filenameFromContentDisposition(header) {
  if (!header) return null;
  let m = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (m) {
    try { return decodeURIComponent(m[2].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  m = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header) || /filename\s*=\s*([^;]+)/i.exec(header);
  if (!m) return null;
  let v = m[1].trim().replace(/\\(["\\])/g, '$1');                 // only \" and \\ are escapes
  if (/[^\x00-\x7f]/.test(v)) {                    // header text arrives as latin1; repair UTF-8 names
    const fixed = Buffer.from(v, 'latin1').toString('utf8');
    if (!fixed.includes('\ufffd')) v = fixed;
  }
  return v;
}

function filenameFromUrl(u) {
  try {
    const url = new URL(u);
    const last = url.pathname.split('/').filter(Boolean).pop() || '';
    let seg = last;
    try { seg = decodeURIComponent(last); } catch { /* keep raw */ }
    return seg || url.hostname;
  } catch { return 'download'; }
}

/** First free "name.ext", "name (1).ext", ... in `dir` (also avoids our unfinished .fetchly files). */
function uniquePath(dir, name, exists = fs.existsSync) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 10000; i++) {
    const n = i === 0 ? name : `${base} (${i})${ext}`;
    const p = path.join(dir, n);
    if (!exists(p) && !exists(p + '.fetchly')) return p;
  }
  throw new Error('Could not find a free file name');
}

const CATEGORIES = {
  Videos: 'mp4 mkv avi mov wmv flv webm m4v mpg mpeg ts',
  Music: 'mp3 wav flac aac ogg m4a wma opus',
  Images: 'jpg jpeg png gif bmp webp svg tif tiff heic ico',
  Documents: 'pdf doc docx xls xlsx ppt pptx txt rtf odt ods csv epub md',
  Archives: 'zip rar 7z tar gz bz2 xz iso img dmg cab',
  Programs: 'exe msi msix appx bat apk jar',
};
const EXT_TO_CATEGORY = {};
for (const [cat, list] of Object.entries(CATEGORIES)) for (const e of list.split(' ')) EXT_TO_CATEGORY[e] = cat;

function categoryFor(filename) {
  const ext = path.extname(String(filename)).slice(1).toLowerCase();
  return EXT_TO_CATEGORY[ext] || 'Other';
}

/** Does this clipboard text look like a link to a file? */
function looksLikeFileUrl(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 2048 || /\s/.test(s)) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const ext = path.extname(u.pathname).slice(1).toLowerCase();
  return !!EXT_TO_CATEGORY[ext];
}

module.exports = { sanitizeFilename, filenameFromContentDisposition, filenameFromUrl, uniquePath, categoryFor, looksLikeFileUrl, CATEGORIES };
