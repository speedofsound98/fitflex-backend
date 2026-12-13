// garmin/fit.js — FIT / GPX / TCX / zip → NormalizedActivity[] (without external_id/provider).
// Used by file import and by both providers (a provider that downloads a .FIT reuses parseFit).
//
// Everything parsed here is untrusted:
//   - XML (GPX/TCX): any DOCTYPE/ENTITY is refused outright, and the parser runs with entity
//     processing off, so XXE and billion-laughs payloads never expand.
//   - FIT: fit-file-parser, run inside a worker thread (see parse-worker.js) so a hostile file
//     can be killed by a real timeout instead of a Promise.race that can't stop sync CPU work.
//   - zip: entry count, per-entry and total uncompressed size are capped before anything is
//     inflated; names with absolute paths or `..` reject the whole archive; nothing touches disk.
//   - every output is capped at MAX_POINTS points and clamped to sane ranges by ingest.js.

const path = require('path');
const { buildDetails } = require('./details');
const { Worker } = require('worker_threads');

const MAX_POINTS = 10000;
const ZIP_MAX_ENTRIES = 2000;
const ZIP_MAX_TOTAL = 200 * 1024 * 1024;
const ZIP_MAX_ENTRY = 25 * 1024 * 1024;
const ZIP_MAX_DEPTH = 1; // Garmin's bulk export nests the FIT files in inner zips
const PARSE_TIMEOUT_MS = 10000;
const TRACK_EXTS = ['.fit', '.gpx', '.tcx'];

class FileError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------- shared helpers ----------

// Maps any provider/file sport label to one of the running sports we keep, or
// returns the cleaned label (ingest.js drops anything that isn't a running sport).
const RUNNING_SPORTS = ['running', 'trail', 'treadmill', 'track', 'virtual_run'];
function normalizeSport(sport, subSport) {
  const s = String(sport ?? '').toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '');
  const sub = String(subSport ?? '').toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '');
  const isRun = /(^|_)(run|running)(_|$)/.test(s) || s === 'trail' || s === 'treadmill' || s === 'track';
  if (!isRun) return s || 'unknown';
  const both = `${s}_${sub}`;
  if (both.includes('trail')) return 'trail';
  if (both.includes('treadmill') || both.includes('indoor')) return 'treadmill';
  if (both.includes('track')) return 'track';
  if (both.includes('virtual')) return 'virtual_run';
  return 'running';
}

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function trackLength(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
  return d;
}

const validLatLng = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng)
  && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0);

// Evenly samples to at most `max` points, keeping both ends.
function capPoints(pts, max = MAX_POINTS) {
  if (pts.length <= max) return pts;
  const step = (pts.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => pts[Math.round(i * step)]);
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const toGeometry = (pts) => (pts.length >= 2 ? capPoints(pts).map(([a, b]) => [round6(a), round6(b)]) : null);

// Elevation gain with a 2 m hysteresis so GPS altitude noise doesn't add up.
function elevationGain(alts) {
  let gain = 0, ref = null;
  for (const a of alts) {
    if (!Number.isFinite(a)) continue;
    if (ref === null || a < ref) ref = a;
    else if (a - ref >= 2) { gain += a - ref; ref = a; }
  }
  return Math.round(gain);
}

function finish({ sport, started_at, distance_m, duration_s, elevation_gain_m, pts, title, details }) {
  return {
    sport,
    started_at: started_at instanceof Date && !Number.isNaN(started_at.getTime()) ? started_at.toISOString() : null,
    distance_m: Number.isFinite(distance_m) ? Math.round(distance_m) : null,
    duration_s: Number.isFinite(duration_s) ? Math.round(duration_s) : null,
    elevation_gain_m: Number.isFinite(elevation_gain_m) ? Math.round(elevation_gain_m) : null,
    geometry: toGeometry(pts),
    title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : null,
    details: details || null,
  };
}

// ---------- XML (GPX / TCX) ----------

function parseXml(buf) {
  const { XMLParser } = require('fast-xml-parser');
  const text = buf.toString('utf8');
  // Refuse DTDs outright: no legitimate GPX/TCX needs one, and it's where XXE and
  // entity-expansion attacks live.
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new FileError('XML_DTD', 'Files with a DOCTYPE are not accepted');
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    removeNSPrefix: true,
    processEntities: false,
    htmlEntities: false,
    parseTagValue: false,
    isArray: (name) => ['trk', 'trkseg', 'trkpt', 'Activity', 'Lap', 'Track', 'Trackpoint'].includes(name),
  });
  try {
    return parser.parse(text);
  } catch {
    throw new FileError('XML_INVALID', 'The file is not valid XML');
  }
}

const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const numOrNaN = (v) => (v == null || v === '' ? NaN : Number(v));
const dateOrNull = (v) => { const d = new Date(v); return v && !Number.isNaN(d.getTime()) ? d : null; };

function parseGpx(buf) {
  const doc = parseXml(buf);
  const gpx = doc.gpx;
  if (!gpx) throw new FileError('GPX_INVALID', 'Not a GPX file');
  const out = [];
  for (const trk of arr(gpx.trk)) {
    const pts = [], alts = [], times = [], samples = [];
    for (const seg of arr(trk.trkseg)) {
      for (const p of arr(seg.trkpt)) {
        const lat = numOrNaN(p['@lat']), lng = numOrNaN(p['@lon']);
        if (!validLatLng(lat, lng)) continue;
        pts.push([lat, lng]);
        alts.push(numOrNaN(p.ele));
        const t = dateOrNull(p.time);
        if (t) times.push(t.getTime());
        // Garmin's TrackPointExtension: hr (bpm), cad (per-leg rpm → ×2 for steps/min)
        const ext = p.extensions?.TrackPointExtension || {};
        const cad = numOrNaN(ext.cad);
        if (t) samples.push({ t: t.getTime(), lat, lng, alt: numOrNaN(p.ele), hr: numOrNaN(ext.hr),
          cad: Number.isFinite(cad) ? cad * 2 : null, pwr: numOrNaN(p.extensions?.power), temp: numOrNaN(ext.atemp) });
        if (pts.length > MAX_POINTS * 20) throw new FileError('TOO_MANY_POINTS', 'The track has too many points');
      }
    }
    if (pts.length < 2) continue;
    // A GPX without a type is assumed to be a run: it was uploaded to the running importer.
    const type = typeof trk.type === 'string' ? trk.type : 'running';
    // A loop, not Math.min(...times): spreading >~120k args overflows the stack.
    let tMin = Infinity, tMax = -Infinity;
    for (const t of times) { if (t < tMin) tMin = t; if (t > tMax) tMax = t; }
    const start = times.length ? new Date(tMin) : dateOrNull(gpx.metadata?.time);
    out.push(finish({
      sport: normalizeSport(/^\d+$/.test(type) ? 'running' : type),
      started_at: start,
      distance_m: trackLength(pts),
      duration_s: times.length >= 2 ? (tMax - tMin) / 1000 : NaN,
      elevation_gain_m: elevationGain(alts),
      pts,
      title: typeof trk.name === 'string' ? trk.name : null,
      details: buildDetails({ format: 'gpx', samples }),
    }));
  }
  return out;
}

function parseTcx(buf) {
  const doc = parseXml(buf);
  const db = doc.TrainingCenterDatabase;
  if (!db) throw new FileError('TCX_INVALID', 'Not a TCX file');
  const out = [];
  for (const act of arr(db.Activities?.Activity)) {
    const pts = [], alts = [], samples = [], laps = [];
    let dist = 0, dur = 0, haveDist = false, calories = 0, haveCal = false;
    const actStart = dateOrNull(act.Id) || dateOrNull(arr(act.Lap)[0]?.['@StartTime']);
    for (const lap of arr(act.Lap)) {
      const ld = numOrNaN(lap.DistanceMeters), lt = numOrNaN(lap.TotalTimeSeconds);
      if (Number.isFinite(ld)) { dist += ld; haveDist = true; }
      if (Number.isFinite(lt)) dur += lt;
      const lc = numOrNaN(lap.Calories);
      if (Number.isFinite(lc)) { calories += lc; haveCal = true; }
      const lx = lap.Extensions?.LX || {};
      const lStart = dateOrNull(lap['@StartTime']);
      const lCad = numOrNaN(lx.AvgRunCadence);
      laps.push({
        start_s: lStart && actStart ? (lStart - actStart) / 1000 : null,
        distance_m: ld, duration_s: lt, calories: lc,
        avg_hr: numOrNaN(lap.AverageHeartRateBpm?.Value), max_hr: numOrNaN(lap.MaximumHeartRateBpm?.Value),
        avg_cadence: Number.isFinite(lCad) ? lCad * 2 : null, avg_power: numOrNaN(lx.AvgWatts), avg_speed: numOrNaN(lx.AvgSpeed),
      });
      for (const trk of arr(lap.Track)) {
        for (const tp of arr(trk.Trackpoint)) {
          const lat = numOrNaN(tp.Position?.LatitudeDegrees), lng = numOrNaN(tp.Position?.LongitudeDegrees);
          alts.push(numOrNaN(tp.AltitudeMeters));
          if (validLatLng(lat, lng)) pts.push([lat, lng]);
          const t = dateOrNull(tp.Time);
          const tpx = tp.Extensions?.TPX || {};
          const rc = numOrNaN(tpx.RunCadence), bc = numOrNaN(tp.Cadence);
          if (t) samples.push({
            t: t.getTime(), lat: validLatLng(lat, lng) ? lat : null, lng: validLatLng(lat, lng) ? lng : null,
            alt: numOrNaN(tp.AltitudeMeters), d: numOrNaN(tp.DistanceMeters), hr: numOrNaN(tp.HeartRateBpm?.Value),
            cad: Number.isFinite(rc) ? rc * 2 : Number.isFinite(bc) ? bc * 2 : null,
            spd: numOrNaN(tpx.Speed), pwr: numOrNaN(tpx.Watts),
          });
          if (alts.length > MAX_POINTS * 20) throw new FileError('TOO_MANY_POINTS', 'The track has too many points');
        }
      }
    }
    out.push(finish({
      sport: normalizeSport(act['@Sport']),
      started_at: actStart,
      distance_m: haveDist ? dist : trackLength(pts),
      duration_s: dur,
      elevation_gain_m: elevationGain(alts),
      pts,
      title: null,
      details: buildDetails({
        format: 'tcx',
        device: typeof act.Creator?.Name === 'string' ? act.Creator.Name : null,
        summary: { moving_s: dur, calories: haveCal ? calories : null },
        samples, laps,
      }),
    }));
  }
  return out;
}

// ---------- FIT ----------

// FIT running cadence is strides per minute (one foot); watches show steps per minute.
function runCadence(c, frac) {
  const n = numOrNaN(c);
  if (!Number.isFinite(n) || n <= 0) return null;
  const f = numOrNaN(frac);
  return (n + (Number.isFinite(f) ? f : 0)) * 2;
}

// "Garmin fr965" etc. from file_id / device_info; free text, cleaned again in details.js.
function fitDevice(data) {
  const ids = [].concat(data?.file_ids || [], data?.file_id || [], data?.device_infos || []);
  for (const d of ids) {
    if (!d || typeof d !== 'object') continue;
    const name = d.product_name || d.garmin_product || d.product;
    if (typeof name === 'string' && name.trim()) {
      const maker = typeof d.manufacturer === 'string' ? d.manufacturer : '';
      const label = `${maker ? maker[0].toUpperCase() + maker.slice(1) + ' ' : ''}${name}`.replace(/_/g, ' ');
      return label.slice(0, 60);
    }
  }
  return null;
}

async function parseFit(buf) {
  const FitParser = require('fit-file-parser').default;
  let data;
  try {
    data = await new FitParser({ force: false, mode: 'list', lengthUnit: 'm', speedUnit: 'm/s' }).parseAsync(buf);
  } catch {
    throw new FileError('FIT_INVALID', 'The FIT file could not be read');
  }
  const records = Array.isArray(data?.records) ? data.records : [];
  const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
  const allLaps = Array.isArray(data?.laps) ? data.laps : [];
  const device = fitDevice(data);
  const out = [];
  for (const s of sessions) {
    const start = dateOrNull(s.start_time);
    if (!start) continue;
    const elapsed = numOrNaN(s.total_elapsed_time);
    const end = s.timestamp ? dateOrNull(s.timestamp) : new Date(start.getTime() + (elapsed || 0) * 1000);
    const inSession = records.filter((r) => {
      const t = dateOrNull(r.timestamp);
      return sessions.length === 1 || (t && t >= start && (!end || t <= end));
    });
    const pts = [], alts = [], samples = [];
    for (const r of inSession) {
      const lat = numOrNaN(r.position_lat), lng = numOrNaN(r.position_long);
      const ok = validLatLng(lat, lng);
      if (ok) pts.push([lat, lng]);
      alts.push(numOrNaN(r.enhanced_altitude ?? r.altitude));
      const t = dateOrNull(r.timestamp);
      if (t) samples.push({
        t: t.getTime(), lat: ok ? lat : null, lng: ok ? lng : null,
        alt: numOrNaN(r.enhanced_altitude ?? r.altitude), d: numOrNaN(r.distance),
        hr: numOrNaN(r.heart_rate), cad: runCadence(r.cadence, r.fractional_cadence),
        pwr: numOrNaN(r.power), spd: numOrNaN(r.enhanced_speed ?? r.speed), temp: numOrNaN(r.temperature),
      });
    }
    const laps = allLaps
      .filter((l) => { const t = dateOrNull(l.start_time); return sessions.length === 1 || (t && t >= start && (!end || t <= end)); })
      .map((l) => {
        const ls = dateOrNull(l.start_time);
        return {
          start_s: ls ? (ls - start) / 1000 : null,
          distance_m: numOrNaN(l.total_distance), duration_s: numOrNaN(l.total_timer_time ?? l.total_elapsed_time),
          avg_hr: numOrNaN(l.avg_heart_rate), max_hr: numOrNaN(l.max_heart_rate),
          avg_cadence: runCadence(l.avg_running_cadence ?? l.avg_cadence, l.avg_fractional_cadence),
          avg_power: numOrNaN(l.avg_power), avg_speed: numOrNaN(l.enhanced_avg_speed ?? l.avg_speed),
          elevation_gain_m: numOrNaN(l.total_ascent), elevation_loss_m: numOrNaN(l.total_descent), calories: numOrNaN(l.total_calories),
        };
      });
    const timer = numOrNaN(s.total_timer_time);
    const ascent = numOrNaN(s.total_ascent);
    const dist = numOrNaN(s.total_distance);
    out.push(finish({
      sport: normalizeSport(s.sport, s.sub_sport),
      started_at: start,
      distance_m: Number.isFinite(dist) ? dist : trackLength(pts),
      duration_s: Number.isFinite(timer) && timer > 0 ? timer : elapsed,
      elevation_gain_m: Number.isFinite(ascent) ? ascent : elevationGain(alts),
      pts,
      title: null,
      details: buildDetails({
        format: 'fit', device, samples, laps,
        summary: {
          elapsed_s: elapsed, moving_s: timer, calories: numOrNaN(s.total_calories),
          avg_hr: numOrNaN(s.avg_heart_rate), max_hr: numOrNaN(s.max_heart_rate), min_hr: numOrNaN(s.min_heart_rate),
          avg_cadence: runCadence(s.avg_running_cadence ?? s.avg_cadence, s.avg_fractional_cadence),
          max_cadence: runCadence(s.max_running_cadence ?? s.max_cadence, s.max_fractional_cadence),
          avg_power: numOrNaN(s.avg_power), max_power: numOrNaN(s.max_power), normalized_power: numOrNaN(s.normalized_power),
          avg_speed: numOrNaN(s.enhanced_avg_speed ?? s.avg_speed), max_speed: numOrNaN(s.enhanced_max_speed ?? s.max_speed),
          elevation_loss_m: numOrNaN(s.total_descent),
          min_alt_m: numOrNaN(s.enhanced_min_altitude ?? s.min_altitude), max_alt_m: numOrNaN(s.enhanced_max_altitude ?? s.max_altitude),
          avg_temp_c: numOrNaN(s.avg_temperature), max_temp_c: numOrNaN(s.max_temperature), min_temp_c: numOrNaN(s.min_temperature),
          training_effect: numOrNaN(s.total_training_effect), anaerobic_effect: numOrNaN(s.total_anaerobic_training_effect),
          avg_vertical_oscillation_mm: numOrNaN(s.avg_vertical_oscillation),
          avg_ground_contact_ms: numOrNaN(s.avg_stance_time),
          avg_stride_m: Number.isFinite(numOrNaN(s.avg_step_length)) ? numOrNaN(s.avg_step_length) / 1000 : null,
          avg_vertical_ratio: numOrNaN(s.avg_vertical_ratio), avg_gct_balance: numOrNaN(s.avg_stance_time_balance),
        },
      }),
    }));
  }
  return out;
}

// Parses one track file by extension. Pure (no isolation) — use createParser() for untrusted input.
async function parseTrackFile(name, buf) {
  const ext = path.extname(String(name)).toLowerCase();
  if (ext === '.fit') return parseFit(buf);
  if (ext === '.gpx') return parseGpx(buf);
  if (ext === '.tcx') return parseTcx(buf);
  throw new FileError('UNSUPPORTED', 'Unsupported file type');
}

// ---------- isolation: one worker per import, real per-file timeout ----------

function createParser({ timeoutMs = PARSE_TIMEOUT_MS } = {}) {
  let worker = null, seq = 0;
  const pending = new Map();

  function spawn() {
    worker = new Worker(path.join(__dirname, 'parse-worker.js'), {
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    worker.unref();
    const w = worker;
    w.on('message', ({ id, ok, activities, code, message }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      if (ok) p.resolve(activities); else p.reject(new FileError(code || 'PARSE_FAILED', message || 'The file could not be read'));
    });
    const failAll = () => {
      if (worker === w) worker = null;
      for (const [id, p] of pending) { clearTimeout(p.timer); pending.delete(id); p.reject(new FileError('PARSE_FAILED', 'The file could not be read')); }
    };
    w.on('error', failAll);
    w.on('exit', failAll);
  }

  function parse(name, buf) {
    if (!worker) spawn();
    const id = ++seq;
    const w = worker;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new FileError('PARSE_TIMEOUT', 'The file took too long to read'));
        if (worker === w) worker = null;
        w.terminate(); // kills a runaway parse; the next file gets a fresh worker
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      // Copy into a transferable ArrayBuffer so the request's buffer pool isn't detached.
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      w.postMessage({ id, name: String(name), buf: ab }, [ab]);
    });
  }

  async function close() {
    const w = worker;
    worker = null;
    if (w) await w.terminate();
  }

  return { parse, close };
}

// ---------- zip ----------

// Unsafe = absolute, drive-letter, backslash-separated or containing a `..` segment.
function unsafeEntryName(name) {
  if (typeof name !== 'string' || !name || name.length > 1024) return true;
  if (name.includes('\0') || name.includes('\\')) return true;
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return true;
  return name.split('/').some((seg) => seg === '..');
}

function openZip(buf) {
  const yauzl = require('yauzl');
  return new Promise((resolve, reject) => {
    // decodeStrings:false → we validate the raw names ourselves (and report them as unsafe paths).
    yauzl.fromBuffer(buf, { lazyEntries: true, validateEntrySizes: true, decodeStrings: false }, (err, zf) => {
      if (err) reject(new FileError('ZIP_INVALID', 'The zip file could not be read'));
      else resolve(zf);
    });
  });
}

function readEntry(zf, entry, budget) {
  return new Promise((resolve, reject) => {
    zf.openReadStream(entry, (err, stream) => {
      if (err) return reject(new FileError('ZIP_INVALID', 'The zip file could not be read'));
      const chunks = [];
      let n = 0;
      stream.on('data', (c) => {
        n += c.length;
        budget.bytes += c.length;
        if (n > ZIP_MAX_ENTRY || budget.bytes > ZIP_MAX_TOTAL) {
          stream.destroy();
          reject(new FileError('ZIP_TOO_LARGE', 'The zip file is too large once unpacked'));
          return;
        }
        chunks.push(c);
      });
      stream.on('error', () => reject(new FileError('ZIP_INVALID', 'The zip file could not be read')));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  });
}

// Walks a zip (and zips nested one level inside it) and calls onFile(name, buf) for each
// .fit/.gpx/.tcx entry, one at a time. Limits are checked from the central directory
// before any entry is inflated, then enforced again on the actual bytes.
async function walkZip(buf, onFile, budget = { bytes: 0, declared: 0, entries: 0 }, depth = 0) {
  const zf = await openZip(buf);
  try {
    // Counted across the outer zip AND every nested one, so nesting can't multiply the limit.
    budget.entries = (budget.entries || 0) + zf.entryCount;
    if (budget.entries > ZIP_MAX_ENTRIES) throw new FileError('ZIP_TOO_MANY', `A zip may hold at most ${ZIP_MAX_ENTRIES} files`);
    // Pass 1: read the central directory only and validate every name and declared size.
    const entries = await new Promise((resolve, reject) => {
      const list = [];
      zf.on('entry', (e) => {
        e.name = Buffer.isBuffer(e.fileName) ? e.fileName.toString('utf8') : String(e.fileName);
        if (unsafeEntryName(e.name)) { reject(new FileError('ZIP_UNSAFE_PATH', 'The zip contains an unsafe file path')); return; }
        list.push(e);
        zf.readEntry();
      });
      zf.on('end', () => resolve(list));
      zf.on('error', (e) => reject(e instanceof FileError ? e : new FileError('ZIP_INVALID', 'The zip file could not be read')));
      zf.readEntry();
    });
    const wanted = entries.filter((e) => {
      const ext = path.extname(e.name).toLowerCase();
      return !e.name.endsWith('/') && (TRACK_EXTS.includes(ext) || (ext === '.zip' && depth < ZIP_MAX_DEPTH));
    });
    for (const e of wanted) {
      if (e.uncompressedSize > ZIP_MAX_ENTRY) throw new FileError('ZIP_TOO_LARGE', 'A file inside the zip is too large');
      budget.declared += e.uncompressedSize;
      if (budget.declared > ZIP_MAX_TOTAL) throw new FileError('ZIP_TOO_LARGE', 'The zip file is too large once unpacked');
    }
    // Pass 2: inflate the wanted entries one by one.
    for (const e of wanted) {
      if (e.isEncrypted()) continue;
      const data = await readEntry(zf, e, budget);
      if (path.extname(e.name).toLowerCase() === '.zip') await walkZip(data, onFile, budget, depth + 1);
      else await onFile(e.name, data);
    }
  } finally {
    zf.close();
  }
}

module.exports = {
  MAX_POINTS, ZIP_MAX_ENTRIES, ZIP_MAX_TOTAL, RUNNING_SPORTS, FileError,
  normalizeSport, parseTrackFile, parseFit, parseGpx, parseTcx, createParser, walkZip, unsafeEntryName,
  capPoints, elevationGain,
};
