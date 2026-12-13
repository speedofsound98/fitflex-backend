// garmin/details.js — the rich part of an imported run: summary metrics, device laps and
// downsampled per-point streams (for the run page's charts, splits and map), plus a data score
// used to decide which copy of a duplicated run to keep.
//
// Parsers (fit.js, inside the worker) call buildDetails() with raw samples; ingest.js calls
// cleanDetails() on whatever arrives, so every number from a file or a provider is clamped and
// every array is capped HERE, whichever path it came through. Nothing is trusted.

const MAX_STREAM_POINTS = 1000;
const MAX_LAPS = 300;
const FORMATS = ['fit', 'tcx', 'gpx', 'api'];

// [min, max, decimals] per summary key. Anything outside is dropped (null), never clamped,
// so a corrupt value can't masquerade as a real one.
const SUMMARY = {
  elapsed_s: [1, 7 * 86400, 0],
  moving_s: [1, 7 * 86400, 0],
  calories: [0, 20000, 0],
  avg_hr: [25, 250, 0], max_hr: [25, 250, 0], min_hr: [25, 250, 0],
  avg_cadence: [20, 300, 0], max_cadence: [20, 300, 0],          // steps per minute
  avg_power: [1, 3000, 0], max_power: [1, 3000, 0], normalized_power: [1, 3000, 0],
  avg_speed: [0.1, 15, 3], max_speed: [0.1, 15, 3],              // m/s
  elevation_loss_m: [0, 20000, 0],
  min_alt_m: [-500, 9000, 1], max_alt_m: [-500, 9000, 1],
  avg_temp_c: [-50, 60, 0], max_temp_c: [-50, 60, 0], min_temp_c: [-50, 60, 0],
  training_effect: [0, 5, 1], anaerobic_effect: [0, 5, 1],
  avg_vertical_oscillation_mm: [1, 300, 1],
  avg_ground_contact_ms: [50, 2000, 0],
  avg_stride_m: [0.1, 4, 2],
  avg_vertical_ratio: [0.5, 30, 1],
  avg_gct_balance: [0, 100, 1],
};
const LAP = {
  start_s: [0, 7 * 86400, 0], distance_m: [0, 1000000, 0], duration_s: [1, 7 * 86400, 0],
  avg_hr: [25, 250, 0], max_hr: [25, 250, 0], avg_cadence: [20, 300, 0], avg_power: [1, 3000, 0],
  avg_speed: [0.1, 15, 3], elevation_gain_m: [0, 20000, 0], elevation_loss_m: [0, 20000, 0], calories: [0, 20000, 0],
};
// Streams: parallel arrays, one entry per kept sample. t = seconds from the first sample, d = metres.
const STREAM = {
  t: [0, 7 * 86400, 0], d: [0, 1000000, 1], alt: [-500, 9000, 1], hr: [25, 250, 0], cad: [20, 300, 0],
  pwr: [1, 3000, 0], spd: [0, 15, 2], lat: [-90, 90, 6], lng: [-180, 180, 6],
};

function inRange(v, [min, max, dec]) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) return null;
  const f = 10 ** dec;
  return Math.round(n * f) / f;
}

function cleanObject(src, spec) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const [k, range] of Object.entries(spec)) {
    const v = inRange(src[k], range);
    if (v !== null) out[k] = v;
  }
  return out;
}

const DEVICE_RE = /^[\p{L}\p{N} ._()+/-]{1,60}$/u;

// Validates and bounds a details object from anywhere. Returns null when there is nothing usable.
function cleanDetails(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (FORMATS.includes(raw.format)) out.format = raw.format;
  if (typeof raw.device === 'string' && DEVICE_RE.test(raw.device.trim())) out.device = raw.device.trim();
  const summary = cleanObject(raw.summary, SUMMARY);
  if (Object.keys(summary).length) out.summary = summary;

  if (Array.isArray(raw.laps)) {
    const laps = raw.laps.slice(0, MAX_LAPS).map(l => cleanObject(l, LAP)).filter(l => l.duration_s && l.distance_m != null);
    if (laps.length) out.laps = laps;
  }

  const s = raw.streams;
  if (s && typeof s === 'object' && Array.isArray(s.t) && s.t.length >= 2) {
    const n = Math.min(s.t.length, MAX_STREAM_POINTS);
    const streams = {};
    for (const [k, range] of Object.entries(STREAM)) {
      if (!Array.isArray(s[k]) || s[k].length < n) continue;
      const col = new Array(n);
      let any = false;
      for (let i = 0; i < n; i++) { col[i] = inRange(s[k][i], range); if (col[i] !== null) any = true; }
      if (any) streams[k] = col;
    }
    // t must exist and never go backwards; otherwise charts and splits would lie.
    const t = streams.t;
    let ok = !!t && t.every(v => v !== null);
    for (let i = 1; ok && i < n; i++) if (t[i] < t[i - 1]) ok = false;
    if (ok) out.streams = streams;
  }
  return Object.keys(out).length ? out : null;
}

const has = (streams, k) => !!streams?.[k]?.some(v => v !== null);

// How much a copy of a run tells you. Higher wins when two copies of one run meet.
// Manual entries (no details) score 0.
function dataScore(details, { geometry } = {}) {
  if (!details && !geometry) return 0;
  const d = details || {}, s = d.summary || {}, st = d.streams;
  let score = 0;
  if (geometry && geometry.length >= 2) score += 3;
  if (has(st, 'hr') || s.avg_hr) score += 3;
  if (st?.t?.length >= 10) score += 2;
  if (has(st, 'alt') || s.max_alt_m != null) score += 1;
  if (has(st, 'cad') || s.avg_cadence) score += 1;
  if (has(st, 'pwr') || s.avg_power) score += 1;
  if (d.laps?.length >= 2) score += 1;
  if (s.calories) score += 1;
  if (s.avg_vertical_oscillation_mm || s.avg_ground_contact_ms) score += 1;
  if (s.training_effect != null) score += 1;
  score += d.format === 'fit' || d.format === 'api' ? 2 : d.format === 'tcx' ? 1 : 0;
  return score;
}

// ---------- building details from raw samples (used by the parsers) ----------

const num = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function mean(arr) {
  let s = 0, n = 0;
  for (const v of arr) if (v !== null && Number.isFinite(v)) { s += v; n++; }
  return n ? s / n : null;
}
function max(arr) {
  let m = null;
  for (const v of arr) if (v !== null && Number.isFinite(v) && (m === null || v > m)) m = v;
  return m;
}
function min(arr) {
  let m = null;
  for (const v of arr) if (v !== null && Number.isFinite(v) && (m === null || v < m)) m = v;
  return m;
}

// samples: [{ t: ms epoch, lat, lng, alt, hr, cad (spm), pwr, spd (m/s), d (m, cumulative), temp }]
// Builds downsampled streams; fills distance from GPS and speed from distance when the file
// lacks them; derives summary fallbacks (the file's own session values win, see buildDetails).
function streamsFrom(samples) {
  const pts = samples.filter(p => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
  if (pts.length < 2) return { streams: null, derived: {} };

  // cumulative distance: the device's if it has one, else GPS
  const haveD = pts.filter(p => num(p.d) !== null).length > pts.length * 0.5;
  let acc = 0, prev = null;
  for (const p of pts) {
    if (!haveD) {
      if (num(p.lat) !== null && num(p.lng) !== null) {
        if (prev) acc += haversine(prev.lat, prev.lng, p.lat, p.lng);
        prev = p;
      }
      p.d = acc;
    } else if (num(p.d) === null) p.d = acc; else acc = p.d;
  }

  const n = Math.min(pts.length, MAX_STREAM_POINTS);
  const step = (pts.length - 1) / (n - 1);
  const keep = Array.from({ length: n }, (_, i) => pts[Math.round(i * step)]);
  const t0 = pts[0].t;
  const col = (f) => keep.map(f);
  const streams = {
    t: col(p => (p.t - t0) / 1000),
    d: col(p => num(p.d)),
    alt: col(p => num(p.alt)),
    hr: col(p => num(p.hr)),
    cad: col(p => num(p.cad)),
    pwr: col(p => num(p.pwr)),
    lat: col(p => num(p.lat)),
    lng: col(p => num(p.lng)),
  };
  // speed: the device's if present, else Δdistance/Δtime over a ±3 point window (GPS is noisy)
  const devSpd = col(p => num(p.spd));
  if (devSpd.filter(v => v !== null).length > n * 0.5) streams.spd = devSpd;
  else {
    streams.spd = streams.t.map((_, i) => {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3);
      const dt = streams.t[b] - streams.t[a], dd = (streams.d[b] ?? 0) - (streams.d[a] ?? 0);
      return dt > 0 ? dd / dt : null;
    });
  }

  // elevation loss with the same 2 m hysteresis as the gain in fit.js
  let loss = 0, ref = null;
  for (const p of pts) {
    const a = num(p.alt);
    if (a === null) continue;
    if (ref === null || a > ref) ref = a;
    else if (ref - a >= 2) { loss += ref - a; ref = a; }
  }
  const all = (k) => pts.map(p => num(p[k]));
  const derived = {
    elapsed_s: (pts[pts.length - 1].t - t0) / 1000,
    avg_hr: mean(all('hr')), max_hr: max(all('hr')), min_hr: min(all('hr')),
    avg_cadence: mean(all('cad').map(v => (v && v > 0 ? v : null))), max_cadence: max(all('cad')),
    avg_power: mean(all('pwr')), max_power: max(all('pwr')),
    max_speed: max(devSpd.some(v => v !== null) ? all('spd') : streams.spd),
    min_alt_m: min(all('alt')), max_alt_m: max(all('alt')),
    elevation_loss_m: all('alt').some(v => v !== null) ? loss : null,
    avg_temp_c: mean(all('temp')), max_temp_c: max(all('temp')), min_temp_c: min(all('temp')),
  };
  return { streams, derived };
}

// summary: the file's own session totals (preferred); samples: per-point data; laps: device laps.
function buildDetails({ format, device, summary = {}, samples = [], laps = [] }) {
  const { streams, derived } = streamsFrom(samples);
  const merged = { ...derived };
  for (const [k, v] of Object.entries(summary)) if (num(v) !== null) merged[k] = num(v);
  return cleanDetails({ format, device, summary: merged, laps, streams });
}

module.exports = { buildDetails, cleanDetails, dataScore, MAX_STREAM_POINTS };
