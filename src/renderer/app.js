import { formatSize, formatSpeed, formatEta, sparkPath, percent, FILTERS, countFilters, filterItems, parseLinks, statusText, CATEGORY_COLORS, extLabel } from './logic.js';
import { icon, iconSvg } from './icons.js';

const api = window.api;
const $ = (s, r = document) => r.querySelector(s);

/** Build DOM safely: all text goes in as text nodes, never as HTML. */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'value' || k === 'disabled' || k === 'hidden') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
// replaceChildren() would print "null" for a missing optional piece: skip empty values instead
const nativeReplace = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function replaceChildren(...kids) {
  return nativeReplace.apply(this, kids.flat(Infinity).filter((k) => k != null && k !== false));
};

if (!api) {
  document.body.textContent = 'Fetchly must be opened from its desktop app.';
  throw new Error('window.api is missing');
}

const ACCENTS = ['#2f80ed', '#7c5cff', '#14b8a6', '#f59e0b', '#ef4444', '#ec4899'];
const SPEEDS = [[0, 'Unlimited'], [256, '256 KB/s'], [512, '512 KB/s'], [1024, '1 MB/s'], [2048, '2 MB/s'], [5120, '5 MB/s'], [10240, '10 MB/s']];
const state = { items: new Map(), order: [], rows: new Map(), filter: 'all', query: '', speedHist: [], detail: null,
  settings: { theme: 'system', accent: '#2f80ed', baseDir: '', sortFolders: true, maxActive: 3, connections: 8, speedLimitKB: 0, adaptive: true, autoResume: true, autoRetry: true, maxRetries: 6, clipboard: true, notifications: true, closeToTray: true, startWithWindows: false, bannerDismissed: false } };

document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = iconSvg(el.dataset.icon); });

// ---------------------------------------------------------------- theme
function applyTheme() {
  const t = state.settings.theme;
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--accent', state.settings.accent);
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
if (api.onTheme) api.onTheme(applyTheme);

async function saveSettings(partial) {
  state.settings = await api.setSettings(partial);
  applyTheme();
  renderBanner();
}

// ---------------------------------------------------------------- toasts + modals
function toast(msg, { bad = false, action = null, ms = 4200 } = {}) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg, action ? h('button', { class: 'act', type: 'button', onclick: () => { action.onclick(); t.remove(); } }, action.label) : null);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), ms);
}

const modalStack = [];
function openModal({ title, body, footer = [], dismissible = true, onClose }) {
  const scrim = h('div', { class: 'scrim', onmousedown: (e) => { if (e.target === scrim && dismissible) close(); } });
  const footEl = h('footer', {}, footer);
  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('header', {}, h('h2', {}, title), dismissible ? h('button', { class: 'btn ghost icon-btn', type: 'button', 'aria-label': 'Close', onclick: () => close() }, icon('x')) : null),
    h('div', { class: 'body' }, body), footEl);
  scrim.append(modal);
  $('#modals').append(scrim);
  const handle = { el: modal, dismissible, close, footEl };
  function close(result) {
    if (!scrim.isConnected) return;
    scrim.remove();
    const i = modalStack.indexOf(handle);
    if (i >= 0) modalStack.splice(i, 1);
    if (onClose) onClose(result);
  }
  modalStack.push(handle);
  return handle;
}

function confirmModal({ title, body, confirmText = 'Continue', danger = false }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; m.close(); resolve(v); };
    const m = openModal({ title, body, onClose: () => finish(false),
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => finish(false) }, 'Keep it'),
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), type: 'button', onclick: () => finish(true) }, confirmText)] });
  });
}

// ---------------------------------------------------------------- list
const ACTIVE = new Set(['queued', 'probing', 'downloading', 'verifying']);

function actionsFor(it) {
  const a = [];
  const act = (ico, label, fn) => a.push({ ico, label, fn });
  if (it.state === 'downloading' || it.state === 'probing' || it.state === 'queued') act('pause', 'Pause', () => api.pause([it.id]));
  if (it.state === 'paused') act('play', 'Resume', () => api.resume([it.id]));
  if (it.state === 'queued' || it.state === 'paused') act('bolt', 'Move to top of the queue', () => { api.prioritize([it.id]); toast('Moved to the top of the queue.'); });
  if (it.state === 'failed') act('refresh', 'Try again', () => api.retry([it.id]));
  if (it.state === 'completed') { act('fileOpen', 'Open file', () => api.open(it.id)); act('folder', 'Show in folder', () => api.show(it.id)); }
  act('list', 'Details and speed graph', () => openDetails(it.id));
  act('link', 'Copy link', async () => { await api.copyLink(it.id); toast('Link copied.'); });
  act('trash', it.state === 'completed' ? 'Remove from list' : 'Cancel download', () => removeFlow(it));
  return a;
}

function makeRow(it) {
  const r = { sig: '' };
  r.avatar = h('div', { class: 'avatar' });
  r.title = h('div', { class: 'title' });
  r.sub = h('div', { class: 'sub' });
  r.map = h('div', { class: 'map' }, Array.from({ length: 48 }, () => h('i')));
  r.pct = h('div', { class: 'pct' });
  r.actions = h('div', { class: 'actions' });
  r.el = h('div', { class: 'row', role: 'listitem', 'data-id': it.id, ondblclick: () => { const cur = state.items.get(it.id); if (cur && cur.state === 'completed') api.open(it.id); } },
    r.avatar, h('div', { class: 'main' }, r.title, r.map, r.sub), r.pct, r.actions);
  return r;
}

function updateRow(r, it) {
  r.title.textContent = it.filename;
  r.avatar.textContent = extLabel(it.filename);
  r.avatar.style.background = CATEGORY_COLORS[it.category] || CATEGORY_COLORS.Other;
  const bad = it.state === 'failed' || it.verified === false;
  r.sub.textContent = `${it.host ? it.host + ' · ' : ''}${statusText(it)}`;
  r.sub.className = 'sub' + (bad ? ' bad' : '');
  r.el.className = `row st-${it.state}`;
  r.map.hidden = it.state === 'completed';
  if (!r.map.hidden) it.map.forEach((v, i) => { r.map.children[i].style.opacity = String(0.12 + 0.88 * v); });
  r.pct.textContent = it.state === 'failed' ? '!' : `${Math.round(percent(it))}%`;
  const sig = `${it.state}|${it.path ? 1 : 0}`;
  if (sig !== r.sig) {
    r.sig = sig;
    r.actions.replaceChildren(actionsFor(it).map((x) => h('button', { class: 'btn ghost', type: 'button', title: x.label, 'aria-label': x.label, onclick: x.fn }, icon(x.ico))));
  }
}

function rowFor(it) {
  let r = state.rows.get(it.id);
  if (!r) { r = makeRow(it); state.rows.set(it.id, r); }
  updateRow(r, it);
  return r;
}

const allItems = () => state.order.map((id) => state.items.get(id)).filter(Boolean);

function renderList() {
  const items = filterItems(allItems(), { query: state.query, filter: state.filter });
  const list = $('#list');
  if (!items.length) {
    list.replaceChildren(h('div', { class: 'empty' }, icon('download'), h('h3', {}, state.query ? 'Nothing found' : 'No downloads here'),
      h('div', {}, state.query ? `No download matches “${state.query}”.` : 'Click Add, paste a link with Ctrl+V, or drop a link on this window.')));
    return;
  }
  list.replaceChildren(items.map((it) => rowFor(it).el));
}

function renderNav() {
  const counts = countFilters(allItems());
  $('#nav').replaceChildren(FILTERS.map((f) => h('button', {
    class: 'nav-item' + (state.filter === f.id ? ' active' : ''), type: 'button', onclick: () => { state.filter = f.id; renderAll(); },
  }, icon({ all: 'list', active: 'download', completed: 'check', failed: 'alert' }[f.id]), h('span', {}, f.label), h('span', { class: 'count' }, counts[f.id]))));
  renderSpeed();
}

function graphEl(values, w, h2, cls) {
  const el = h('span', { class: cls });
  const sp = sparkPath(values, w, h2);
  el.innerHTML = `<svg viewBox="0 0 ${w} ${h2}" preserveAspectRatio="none"><path class="area" d="${sp.area}"/><path class="line" d="${sp.line}"/></svg>`;   // numbers only
  return el;
}

const totalSpeed = () => allItems().filter((i) => ACTIVE.has(i.state)).reduce((s, i) => s + (i.speed || 0), 0);

function renderSpeed() {
  const act = allItems().filter((i) => ACTIVE.has(i.state));
  const speed = totalSpeed();
  $('#speedcard').replaceChildren(h('b', {}, speed > 0 ? `↓ ${formatSpeed(speed)}` : 'Idle'), `${act.length} download${act.length === 1 ? '' : 's'} in progress`, graphEl(state.speedHist, 160, 36, 'spark'));
}

function renderHeader() {
  $('#title').textContent = (FILTERS.find((f) => f.id === state.filter) || FILTERS[0]).label;
  const n = filterItems(allItems(), { query: state.query, filter: state.filter }).length;
  const total = allItems().filter((i) => i.state === 'completed').reduce((s, i) => s + Math.max(0, i.size), 0);
  $('#subtitle').textContent = `${n} ${n === 1 ? 'download' : 'downloads'}${state.filter !== 'active' && total ? ` · ${formatSize(total)} downloaded in total` : ''}`;
}

function renderBanner() {
  const b = $('#banner');
  if (state.settings.bannerDismissed) { b.hidden = true; return; }
  b.hidden = false;
  b.replaceChildren(icon('puzzle'), h('div', { class: 'grow' }, 'Catch downloads from Chrome and Edge automatically with the Fetchly browser extension.'),
    h('button', { class: 'btn small', type: 'button', onclick: () => openSettings(true) }, 'Set it up'),
    h('button', { class: 'btn ghost small icon-btn', type: 'button', 'aria-label': 'Dismiss', onclick: () => saveSettings({ bannerDismissed: true }) }, icon('x')));
}

function renderAll() { renderNav(); renderHeader(); renderList(); renderBanner(); }

function applyUpdate(items) {
  let structural = false;
  for (const it of items) {
    const prev = state.items.get(it.id);
    if (!prev) { state.order.unshift(it.id); structural = true; } else if (prev.state !== it.state) structural = true;
    state.items.set(it.id, it);
    const r = state.rows.get(it.id);
    if (r) updateRow(r, it);
  }
  if (structural) renderAll(); else { renderSpeed(); }
  if (state.detail) { const cur = state.items.get(state.detail.id); if (cur) refreshDetails(cur); }
}

async function removeFlow(it) {
  const completed = it.state === 'completed';
  const del = h('input', { type: 'checkbox' });
  const ok = await confirmModal({
    title: completed ? 'Remove from the list?' : 'Cancel this download?', confirmText: completed ? 'Remove' : 'Cancel download', danger: true,
    body: h('div', {}, h('p', { style: 'word-break:break-all' }, it.filename),
      completed ? h('label', { class: 'toggle' }, del, 'Also delete the file from my PC') : h('p', { class: 'note' }, 'What was already downloaded is deleted.')),
  });
  if (ok) await api.remove([it.id], completed && del.checked);
}

// ---------------------------------------------------------------- details + live speed graph
function openDetails(id) {
  if (!state.items.get(id)) return;
  const cells = {};
  const cell = (key, label) => { const v = h('b', {}, '—'); cells[key] = v; return h('div', { class: 'stat' }, h('span', {}, label), v); };
  const title = h('div', { class: 'title', style: 'word-break:break-all' });
  const sub = h('div', { class: 'sub' });
  const graph = h('div', { class: 'graph' });
  openModal({
    title: 'Download details', onClose: () => { state.detail = null; },
    body: h('div', {}, title, sub, graph, h('div', { class: 'stats' },
      cell('speed', 'Speed now'), cell('avg', 'Average speed'), cell('peak', 'Peak speed'), cell('done', 'Downloaded'), cell('left', 'Remaining'), cell('size', 'Total size'),
      cell('eta', 'Time left'), cell('conn', 'Connections'), cell('retries', 'Retries'), cell('resume', 'Resume support'), cell('prio', 'Priority'))),
    footer: [h('button', { class: 'btn primary', type: 'button', onclick: () => modalStack[modalStack.length - 1].close() }, 'Close')],
  });
  state.detail = { id, cells, graph, title, sub };
  refreshDetails(state.items.get(id));
}

function refreshDetails(it) {
  const d = state.detail;
  if (!d || d.id !== it.id) return;
  const c = d.cells;
  d.title.textContent = it.filename; d.sub.textContent = `${it.host} · ${statusText(it)}`;
  c.speed.textContent = it.speed > 0 ? formatSpeed(it.speed) : '—'; c.avg.textContent = it.avgSpeed > 0 ? formatSpeed(it.avgSpeed) : '—'; c.peak.textContent = it.peakSpeed > 0 ? formatSpeed(it.peakSpeed) : '—';
  c.done.textContent = formatSize(it.received); c.left.textContent = it.remaining != null ? formatSize(it.remaining) : '—'; c.size.textContent = formatSize(it.size);
  c.eta.textContent = it.eta != null ? formatEta(it.eta) : '—';
  c.conn.textContent = it.state === 'downloading' ? `${it.connections} of ${it.targetConnections}` : '—';
  c.retries.textContent = String(it.retries || 0);
  c.resume.textContent = it.resumable ? 'Yes (several connections)' : 'No (one connection)';
  c.prio.textContent = it.priority > 0 ? 'High' : it.priority < 0 ? 'Low' : 'Normal';
  d.graph.replaceChildren(graphEl(it.speedHistory, 520, 90, 'bigspark'), h('span', { class: 'peak' }, `${formatSpeed(Math.max(...(it.speedHistory.length ? it.speedHistory : [0]), 0)) || '0 B/s'} max`));
}

// ---------------------------------------------------------------- add dialog
function openAdd(prefill = '') {
  const ta = h('textarea', { class: 'text-input', placeholder: 'Paste one or more links, one per line', 'aria-label': 'Links' });
  ta.value = prefill;
  const preview = h('div', { class: 'preview' });
  const dir = h('input', { class: 'text-input', type: 'text', placeholder: state.settings.baseDir || 'Default folder', 'aria-label': 'Save to' });
  const conn = h('select', { class: 'text-input', 'aria-label': 'Connections' }, [['0', 'Default'], ['1', '1'], ['2', '2'], ['4', '4'], ['8', '8'], ['16', '16']].map(([v, l]) => h('option', { value: v }, l)));
  const startNow = h('input', { type: 'checkbox', checked: true, 'aria-label': 'Start now' });
  const checksum = h('input', { class: 'text-input', type: 'text', placeholder: 'SHA-256, SHA-1 or MD5 (optional)', 'aria-label': 'Checksum' });
  const checksumField = h('label', { class: 'field' }, h('span', {}, 'Checksum'), checksum);
  const addBtn = h('button', { class: 'btn primary', type: 'button', onclick: submit }, 'Download');
  let timer = null, seq = 0;

  function update() {
    const links = parseLinks(ta.value);
    addBtn.disabled = !links.length;
    addBtn.textContent = links.length > 1 ? `Download ${links.length} files` : 'Download';
    checksumField.hidden = links.length !== 1;
    preview.className = 'preview'; preview.textContent = '';
    clearTimeout(timer);
    if (links.length === 1) {
      const n = ++seq;
      preview.textContent = 'Checking the link…';
      timer = setTimeout(async () => {
        const r = await api.probe(links[0]);
        if (n !== seq) return;
        if (r.ok) { preview.className = 'preview ok'; preview.textContent = `${r.filename} · ${r.size >= 0 ? formatSize(r.size) : 'size unknown'}${r.acceptRanges ? ' · fast download supported' : ''}`; }
        else { preview.className = 'preview bad'; preview.textContent = `Could not reach this link: ${r.error}`; }
      }, 450);
    } else if (links.length > 1) preview.textContent = `${links.length} links found`;
  }

  async function submit() {
    const links = parseLinks(ta.value);
    if (!links.length) return;
    const r = await api.add({ urls: links, dir: dir.value.trim(), connections: Number(conn.value), startPaused: !startNow.checked, checksum: links.length === 1 ? checksum.value.trim() : '' });
    if (r.rejected.length) toast(`${r.rejected[0].reason}${r.rejected.length > 1 ? ` (+${r.rejected.length - 1} more)` : ''}`, { bad: true });
    if (r.added.length) {
      m.close();
      toast(`${r.added.length} download${r.added.length === 1 ? '' : 's'} added.`);
      state.filter = 'all'; state.query = ''; $('#q').value = '';
      const list = await api.list(); state.items = new Map(list.map((i) => [i.id, i])); state.order = list.map((i) => i.id); renderAll();
    }
  }

  ta.addEventListener('input', update);
  const m = openModal({
    title: 'Add downloads',
    body: h('div', {}, ta, preview,
      h('div', { class: 'field' }, h('span', {}, 'Save to'), h('div', { class: 'inline' }, dir, h('button', { class: 'btn', type: 'button', onclick: async () => { const d = await api.chooseFolder(); if (d) dir.value = d; } }, 'Choose…'))),
      h('div', { class: 'inline', style: 'justify-content:space-between;margin:10px 0' },
        h('label', { class: 'inline' }, h('span', { style: 'font-weight:600;font-size:13px' }, 'Connections'), conn),
        h('label', { class: 'toggle' }, startNow, 'Start right away')),
      checksumField),
    footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), addBtn],
  });
  update();
  ta.focus();
}

// ---------------------------------------------------------------- settings
async function openSettings(toExtension = false) {
  const body = h('div', {});
  let pairing = { code: '…', port: 0 };
  const draw = () => {
    const s = state.settings;
    const seg = (key, values, labels) => h('div', { class: 'seg' }, ...values.map((v, n) => h('button', { type: 'button', class: s[key] === v ? 'on' : '', onclick: async () => { await saveSettings({ [key]: v }); draw(); } }, labels[n])));
    const toggle = (key, label, help) => h('div', { class: 'setting' }, h('div', {}, label, help ? h('small', {}, help) : null),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: s[key], 'aria-label': label, onchange: async (e) => { await saveSettings({ [key]: e.target.checked }); } })));
    const select = (key, options, label) => h('div', { class: 'setting' }, label,
      h('select', { class: 'text-input', 'aria-label': label, onchange: async (e) => { await saveSettings({ [key]: Number(e.target.value) }); } }, options.map(([v, l]) => h('option', { value: String(v), selected: s[key] === v }, l))));
    const dirInput = h('input', { class: 'text-input', type: 'text', value: s.baseDir, 'aria-label': 'Download folder', onchange: (e) => saveSettings({ baseDir: e.target.value.trim() }) });
    body.replaceChildren(
      h('div', { class: 'setting' }, h('div', {}, 'Theme', h('small', {}, 'System follows Windows')), seg('theme', ['system', 'light', 'dark'], ['System', 'Light', 'Dark'])),
      h('div', { class: 'setting' }, 'Accent color', h('div', { class: 'swatches' }, ACCENTS.map((c) => { const b = h('button', { type: 'button', class: s.accent === c ? 'on' : '', 'aria-label': c, onclick: async () => { await saveSettings({ accent: c }); draw(); } }); b.style.background = c; return b; }))),
      h('div', { class: 'field' }, h('span', {}, 'Download folder'), h('div', { class: 'inline' }, dirInput, h('button', { class: 'btn', type: 'button', onclick: async () => { const d = await api.chooseFolder(); if (d) { await saveSettings({ baseDir: d }); draw(); } } }, 'Choose…'))),
      toggle('sortFolders', 'Sort into folders by type', 'Videos, Music, Documents, Programs…'),
      toggle('adaptive', 'Adaptive connections', 'Adds connections only while they help, replaces very slow ones, and backs off when a server pushes back'),
      toggle('autoResume', 'Resume unfinished downloads when Fetchly starts'),
      toggle('autoRetry', 'Retry automatically when a connection fails'),
      select('maxRetries', [1, 3, 6, 10].map((n) => [n, String(n)]), 'Retries per connection'),
      select('maxActive', [1, 2, 3, 4, 5, 6, 8, 10].map((n) => [n, String(n)]), 'Downloads at the same time'),
      select('connections', [1, 2, 4, 8, 16].map((n) => [n, String(n)]), 'Connections per download'),
      select('speedLimitKB', SPEEDS, 'Speed limit'),
      toggle('clipboard', 'Offer to download links I copy', 'Only links that look like files'),
      toggle('notifications', 'Notify me when a download finishes'),
      toggle('closeToTray', 'Keep running in the tray when I close the window'),
      toggle('startWithWindows', 'Start with Windows'),
      h('div', { id: 'ext-section' },
        h('div', { class: 'group-title' }, 'Browser extension (Chrome and Edge)'),
        h('p', { class: 'note', style: 'margin-top:4px' }, 'Catches downloads in your browser and sends them here. If Fetchly is closed, the browser downloads as usual.'),
        h('div', { class: 'field' }, h('span', {}, 'Your pairing code'), h('div', { class: 'code', id: 'pair-code' }, pairing.code)),
        h('div', { class: 'toolrow' },
          h('button', { class: 'btn small', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(pairing.code); toast('Code copied.'); } catch { toast('Select the code and press Ctrl+C.', { bad: true }); } } }, icon('link'), 'Copy code'),
          h('button', { class: 'btn small', type: 'button', onclick: () => api.openExtensionFolder() }, icon('folder'), 'Open extension folder'),
          h('button', { class: 'btn small', type: 'button', onclick: async () => { if (await confirmModal({ title: 'Make a new code?', confirmText: 'New code', body: h('p', {}, 'The browser extension stops working until you paste the new code into it.') })) { pairing = await api.regeneratePairing(); draw(); } } }, 'New code')),
        h('ol', { class: 'steps' },
          h('li', {}, 'Click “Open extension folder” and keep that folder open.'),
          h('li', {}, 'In Chrome or Edge open the address chrome://extensions (or edge://extensions) and turn on Developer mode.'),
          h('li', {}, 'Click “Load unpacked” and choose the extension folder.'),
          h('li', {}, 'Click the Fetchly icon in the toolbar, open Settings, paste the code and press “Save and test”.'))));
  };
  try { pairing = await api.getPairing(); } catch { /* keep placeholder */ }
  draw();
  openModal({ title: 'Settings', body, footer: [h('button', { class: 'btn primary', type: 'button', onclick: () => modalStack[modalStack.length - 1].close() }, 'Done')] });
  if (toExtension) setTimeout(() => { const el = document.getElementById('ext-section'); if (el) el.scrollIntoView(); }, 50);
}

// ---------------------------------------------------------------- wiring
$('#q').addEventListener('input', (e) => { state.query = e.target.value; renderHeader(); renderList(); });
$('#btn-add').addEventListener('click', () => openAdd());
$('#btn-pause').addEventListener('click', () => api.pauseAll());
$('#btn-resume').addEventListener('click', () => api.resumeAll());
$('#btn-clear').addEventListener('click', async () => { const n = await api.clearCompleted(); toast(n ? `Removed ${n} finished download${n === 1 ? '' : 's'} from the list.` : 'Nothing to clear.'); });
$('#btn-settings').addEventListener('click', () => openSettings());

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#q').focus(); $('#q').select(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); if (!modalStack.length) openAdd(); }
  if (e.key === 'Escape') { const top = modalStack[modalStack.length - 1]; if (top && top.dismissible) top.close(); }
});
document.addEventListener('paste', (e) => {
  if (modalStack.length || e.target.closest('input, textarea')) return;
  const links = parseLinks(e.clipboardData ? e.clipboardData.getData('text') : '');
  if (links.length) { e.preventDefault(); openAdd(links.join('\n')); }
});
let drag = 0;
const zone = $('#dropzone');
const looksLikeLinks = (e) => e.dataTransfer && ['text/uri-list', 'text/plain'].some((t) => [...e.dataTransfer.types].includes(t));
window.addEventListener('dragenter', (e) => { if (looksLikeLinks(e)) { drag += 1; zone.hidden = false; } });
window.addEventListener('dragleave', () => { drag = Math.max(0, drag - 1); if (!drag) zone.hidden = true; });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); drag = 0; zone.hidden = true;
  const links = parseLinks((e.dataTransfer && (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain'))) || '');
  if (links.length) openAdd(links.join('\n'));
});

if (api.onUpdate) api.onUpdate((items) => applyUpdate(items));
if (api.onRemoved) api.onRemoved((ids) => { for (const id of ids) { state.items.delete(id); state.rows.delete(id); } state.order = state.order.filter((id) => !ids.includes(id)); renderAll(); });
if (api.onClipboard) api.onClipboard((url) => toast(`Link copied: ${url.length > 60 ? url.slice(0, 57) + '…' : url}`, { ms: 9000, action: { label: 'Download', onclick: () => openAdd(url) } }));

setInterval(() => { state.speedHist.push(totalSpeed()); if (state.speedHist.length > 60) state.speedHist.shift(); renderSpeed(); }, 1000);

(async function init() {
  try { state.settings = await api.getSettings(); } catch { /* defaults */ }
  applyTheme();
  const list = await api.list();
  state.items = new Map(list.map((i) => [i.id, i]));
  state.order = list.map((i) => i.id);
  renderAll();
})();
