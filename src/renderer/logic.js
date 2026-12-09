// Pure helpers for the window (no DOM).
export function formatSize(b) {
  if (b == null || !Number.isFinite(b) || b < 0) return '—';
  if (b < 1024) return `${Math.round(b)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = b / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export const formatSpeed = (bps) => (bps > 0 ? `${formatSize(bps)}/s` : '');

export function formatEta(s) {
  if (s == null || !Number.isFinite(s) || s < 0) return '';
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function percent(it) {
  if (it.state === 'completed') return 100;
  return it.size > 0 ? Math.max(0, Math.min(100, (it.received / it.size) * 100)) : 0;
}

export function relTime(ts, now = Date.now()) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

const ACTIVE = ['queued', 'probing', 'downloading', 'verifying', 'paused'];
export const FILTERS = [
  { id: 'all', label: 'All downloads', test: () => true },
  { id: 'active', label: 'In progress', test: (i) => ACTIVE.includes(i.state) },
  { id: 'completed', label: 'Completed', test: (i) => i.state === 'completed' },
  { id: 'failed', label: 'Failed', test: (i) => i.state === 'failed' },
];

export function countFilters(items) {
  const out = {};
  for (const f of FILTERS) out[f.id] = items.filter(f.test).length;
  return out;
}

export function filterItems(items, { query = '', filter = 'all' } = {}) {
  const f = FILTERS.find((x) => x.id === filter) || FILTERS[0];
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((i) => f.test(i) && terms.every((t) => `${i.filename} ${i.host}`.toLowerCase().includes(t)));
}

/** Every http(s) link in a piece of text, without duplicates. */
export function parseLinks(text) {
  const seen = new Set(), out = [];
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const u = m[0].replace(/[),.;:!?]+$/, '');
    if (!seen.has(u)) { seen.add(u); out.push(u); }
  }
  return out;
}

export function statusText(it, now = Date.now()) {
  const pct = Math.round(percent(it));
  switch (it.state) {
    case 'queued': return 'Waiting in line';
    case 'probing': return 'Connecting…';
    case 'verifying': return 'Checking the checksum…';
    case 'paused': return `Paused · ${pct}%`;
    case 'failed': return it.error || 'Failed';
    case 'completed': return [formatSize(it.size), relTime(it.completedAt, now), it.verified === true ? 'checksum verified' : it.verified === false ? 'CHECKSUM DOES NOT MATCH' : ''].filter(Boolean).join(' · ');
    default: return [`${formatSize(it.received)} of ${it.size > 0 ? formatSize(it.size) : '?'}`, formatSpeed(it.speed), it.eta != null ? `${formatEta(it.eta)} left` : '', it.connections > 0 ? `${it.connections} connection${it.connections === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
  }
}

export const CATEGORY_COLORS = { Videos: '#8e5cf7', Music: '#e8590c', Images: '#0ca678', Documents: '#1c7ed6', Archives: '#e67700', Programs: '#d6336c', Other: '#6c757d' };
export function extLabel(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(name || ''));
  return m ? m[1].toUpperCase() : '•';
}

/** Path data for a small speed graph (numbers only, so it is safe to put into an SVG). */
export function sparkPath(values, w = 160, h = 36) {
  const v = values && values.length ? values : [0];
  const peak = Math.max(...v, 1);
  const step = v.length > 1 ? w / (v.length - 1) : w;
  const pts = v.map((y, i) => [Math.round(i * step * 10) / 10, Math.round((h - 1 - (y / peak) * (h - 3)) * 10) / 10]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join(' ');
  return { line, area: `${line} L${pts[pts.length - 1][0]} ${h} L0 ${h} Z`, peak };
}
