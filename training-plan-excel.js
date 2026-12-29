// training-plan-excel.js — spreadsheets ⇄ training plans (see training-plan.js for the plan's shape).
//   readPlanFile(buffer, filename, today) → [{ sheet, name, start_date, days, weeks, stats }]
//   writePlanFile(plan)                   → Buffer (.xlsx), one row per session, which imports again
// Three layouts are understood, one draft per sheet that has one of them:
//   sessions  Week | Week of | Phase | Day | Activity | Km | Minutes | Note     (our own export)
//   numbered  Wk | Week of | Phase | Run 1 km | Run 1 Type | Run 2 km | …
//   weekdays  Week | Dates | Sun | Mon | Wed | Fri/Sat (Long Run) | …
const { Readable } = require('stream');
const ExcelJS = require('exceljs');
const yauzl = require('yauzl');

const MAX_UNZIPPED = 40 * 1024 * 1024;
const MAX_ROWS = 600;
const MAX_COLS = 60;
const DAY_MS = 864e5;
const DEFAULT_DAYS = [0, 2, 5, 3, 1, 4, 6];   // 0 = Monday
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// "nov", "sept", "november" → 10, 8, 10. Not "marathon".
const monthOf = (word) => (word.length < 3 ? -1 : MONTHS.findIndex(m => m.startsWith(word)));

const RUN_TYPES = ['easy', 'long', 'tempo', 'intervals', 'fartlek', 'hills', 'strides', 'recovery', 'race_pace', 'race'];
const OTHER_TYPES = ['strength', 'bike', 'swim', 'yoga', 'mobility', 'soccer', 'other'];
const TYPE_LABEL = {
  easy: 'Easy run', long: 'Long run', tempo: 'Tempo', intervals: 'Intervals', fartlek: 'Fartlek', hills: 'Hills',
  strides: 'Strides', recovery: 'Recovery run', race_pace: 'Race pace', race: 'Race',
  strength: 'Strength', bike: 'Cycling', swim: 'Swimming', yoga: 'Yoga', mobility: 'Mobility', soccer: 'Soccer', other: 'Other',
};
// First match wins: "Soccer / intervals" is soccer, "Race pace" isn't a race.
const TYPE_WORDS = [
  ['soccer', /\b(soccer|football)\b|כדורגל/],
  ['strength', /\b(strength|gym|weights?|lift(ing)?)\b|כוח/],
  ['bike', /\b(bike|biking|cycling|ride|spin(ning)?)\b|אופניים/],
  ['swim', /\bswim(ming)?\b|שחייה/],
  ['yoga', /\b(yoga|pilates)\b|יוגה|פילאטיס/],
  ['mobility', /\b(mobility|stretch(ing|es)?)\b|מוביליטי|מתיחות/],
  ['race_pace', /\b(race|marathon|goal)[- ]?pace\b|\bh?mp\b|קצב תחרות/],
  ['race', /\brace\b|תחרות|מרוץ/],
  ['long', /\blong\b|ארוכה/],
  ['tempo', /\b(tempo|threshold)\b|טמפו/],
  ['fartlek', /\bfartlek\b|פארטלק/],
  ['hills', /\bhills?\b|עליות/],
  ['strides', /\bstrides?\b|האצות/],
  ['intervals', /\b(intervals?|reps|repeats)\b|\d\s?[x×]\s?\d|אינטרוול/],
  ['recovery', /\brecovery\b|התאוששות/],
  ['easy', /\b(easy|run|jog)\b|קלה|ריצה/],
  ['other', /\b(cross|cardio|other)\b/],
];
const SKIP = /^(rest\b.*|off|none|no run|[-–—.\s]*|[-–—]\s.*|מנוחה.*)$/i;

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const low = (s) => norm(s).toLowerCase();
const iso = (d) => d.toISOString().slice(0, 10);
const round = (n) => Math.round(n * 100) / 100;

function typeOf(text) {
  const t = low(text);
  return TYPE_WORDS.find(([, re]) => re.test(t))?.[0] ?? null;
}

// ---------- file → grid of plain values (string | number | Date | '') ----------

function plain(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v;
  if (typeof v === 'number') return v;
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return norm(v.richText.map(r => r.text).join(''));
    if ('result' in v) return plain(v.result);
    if ('text' in v) return plain(v.text);
    return '';                                    // errors, formulas without a stored result
  }
  return norm(v).slice(0, 500);
}

// An .xlsx is a zip, and a tiny one can unpack into gigabytes: unpack it once, counting and keeping
// nothing, before ExcelJS does. (Counted for real: the sizes written in a zip can lie.)
function checkUnzippedSize(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (err, zip) => {
      if (err) return reject(err);
      let total = 0, entries = 0;
      const stop = (e) => { zip.close(); reject(e); };
      zip.on('entry', (entry) => {
        entries += 1;
        if (entries > 2000) return stop(new Error('too many files'));
        zip.openReadStream(entry, (e, stream) => {
          if (e) return stop(e);
          stream.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_UNZIPPED) stream.destroy(new Error('too big'));
          });
          stream.on('error', stop);
          stream.on('end', () => zip.readEntry());
        });
      });
      zip.on('end', resolve);
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

async function readGrids(buffer, filename) {
  const wb = new ExcelJS.Workbook();
  if (/\.csv$/i.test(filename)) {
    // Keep cells as text: the CSV reader's own date guessing swaps day and month.
    await wb.csv.read(Readable.from([buffer]), { map: (v) => v });
  } else {
    await checkUnzippedSize(buffer);
    await wb.xlsx.load(buffer);
  }
  const grids = [];
  wb.eachSheet((ws) => {
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (rows.length >= MAX_ROWS) return;
      const cells = [];
      const n = Math.min(row.cellCount, MAX_COLS);
      for (let c = 1; c <= n; c++) cells.push(plain(row.getCell(c).value));
      rows.push(cells);
    });
    if (rows.length && grids.length < 20) grids.push({ sheet: norm(ws.name).slice(0, 60), rows });
  });
  return grids;
}

// ---------- dates ----------

// "2026-10-20", "Oct 27", "27 Oct 2026", "Aug 13 -Aug 19" (its first date), "27/10/26" (day first).
// → { y (or null), m, d }
function parseDate(v) {
  if (v instanceof Date) return { y: v.getUTCFullYear(), m: v.getUTCMonth(), d: v.getUTCDate() };
  const s = low(v).slice(0, 60);
  let m = /\b(20\d\d)-(\d\d?)-(\d\d?)\b/.exec(s);
  if (m) return check(+m[1], m[2] - 1, +m[3]);
  m = /\b(\d\d?)[/.](\d\d?)(?:[/.](\d{4}|\d\d))?\b/.exec(s);
  if (m) return check(m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null, m[2] - 1, +m[1]);
  m = /\b([a-z]{3,9})\.? (\d\d?)\b(?:,? (20\d\d))?/.exec(s);
  if (m && monthOf(m[1]) >= 0) return check(m[3] ? +m[3] : null, monthOf(m[1]), +m[2]);
  m = /\b(\d\d?) ([a-z]{3,9})\b\.?(?:,? (20\d\d))?/.exec(s);
  if (m && monthOf(m[2]) >= 0) return check(m[3] ? +m[3] : null, monthOf(m[2]), +m[1]);
  return null;
}
function check(y, m, d) {
  const t = new Date(Date.UTC(y ?? 2024, m, d));
  return t.getUTCMonth() === m && t.getUTCDate() === d ? { y, m, d } : null;
}

const weekday = (d) => (d.getUTCDay() + 6) % 7;     // 0 = Monday

// The plan's first day. Every dated week votes (its date minus its position), snapped back to a Monday,
// or to a Sunday when the file's weeks start on Sundays, so one odd date doesn't move the plan.
function planStart(rows, dates, sundayFirst, today) {
  // A date without a year takes the year that puts it nearest to a full date in the file, or to today.
  let ref = null;
  for (const v of [...dates.map(d => d.raw), ...rows.slice(0, 5).flat()]) {
    const p = parseDate(v);
    if (p?.y) { ref = Date.UTC(p.y, p.m, p.d); break; }
  }
  ref ??= today.getTime();
  const votes = new Map();
  const refYear = new Date(ref).getUTCFullYear();
  const full = dates.map(({ raw, i }) => {
    const p = parseDate(raw);
    if (!p) return null;
    const ys = p.y ? [p.y] : [refYear - 1, refYear, refYear + 1];
    const t = ys.map(y => Date.UTC(y, p.m, p.d)).sort((a, b) => Math.abs(a - ref) - Math.abs(b - ref))[0];
    return { d: new Date(t), i };
  }).filter(Boolean);
  const sundays = full.filter(({ d }) => weekday(d) === 6).length;
  const anchor = sundayFirst || (full.length > 0 && sundays * 2 > full.length) ? 6 : 0;
  for (const { d, i } of full) {
    const first = d.getTime() - i * 7 * DAY_MS;
    const start = first - ((weekday(new Date(first)) - anchor + 7) % 7) * DAY_MS;
    votes.set(start, (votes.get(start) || 0) + 1);
  }
  if (votes.size) return iso(new Date([...votes].sort((a, b) => b[1] - a[1])[0][0]));
  // No dates at all: start next week.
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return iso(new Date(t + (((anchor - weekday(new Date(t)) + 7) % 7) || 7) * DAY_MS));
}

// ---------- cells → sessions ----------

const amount = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? round(v) : null;
  const m = /^(\d{1,4}(?:[.,]\d{1,3})?)\s*(?:km|k|min|mins|minutes|ק"מ|דק׳)?$/i.exec(norm(v));
  return m ? round(Number(m[1].replace(',', '.'))) : null;
};

// The words that only repeat the type or the amount aren't a note.
function noteFrom(text, type) {
  const left = low(text)
    .replace(/\d+(?:[.,]\d+)?\s*(km|k|mins?|minutes?)\b/g, '')
    .replace(/\b(run|jog|the|a)\b/g, '')
    .replace(low(TYPE_LABEL[type]).replace(' run', ''), '')
    .replace(/[^\p{L}\p{N}]/gu, '');
  return left ? norm(text).slice(0, 300) : '';
}

// A weekday cell: 8 · "8 km easy" · "Soccer / 6x2min" · "45 min strength" · 0 or "Rest" (nothing).
function sessionFromCell(v, headerType) {
  if (v === '' || v instanceof Date) return null;
  const n = amount(v);
  const minutesOnly = typeof v === 'string' && /^\d[\d.,]*\s*(min|mins|minutes)$/i.test(v);
  if (n !== null) {
    if (n === 0) return null;
    return minutesOnly ? { type: headerType || 'easy', km: null, min: Math.round(n), note: '' }
      : { type: headerType || 'easy', km: n, min: null, note: '' };
  }
  const text = String(v);
  if (SKIP.test(text)) return null;
  const type = typeOf(text) || headerType || 'other';
  const km = /(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:km|k)\b/i.exec(text);
  // "6x2min" is a set of repeats, not a 2-minute session.
  const min = /(?:^|[^\dx×.,\s]|[^\dx×]\s)\s*(\d{1,3})\s*(?:mins?|minutes?)\b/i.exec(text);
  const isRun = RUN_TYPES.includes(type);
  return {
    type,
    km: isRun && km ? round(Number(km[1].replace(',', '.'))) : null,
    min: min && !(isRun && km) ? Number(min[1]) : null,
    note: noteFrom(text, type),
  };
}

const find = (head, re, from = 0) => head.findIndex((h, i) => i >= from && re.test(h));

// ---------- layouts: each returns { days, sundayFirst, weeks: [{ date, phase, note, sessions }] } or null ----------

function readSessions(rows, h) {
  const head = rows[h].map(low);
  const C = {
    week: find(head, /^(week|wk)$/), date: find(head, /^week of$/), phase: find(head, /^phase$/), day: find(head, /^day$/),
    type: find(head, /^(activity|type)$/), km: find(head, /^km$/), min: find(head, /^(min|minutes)$/), note: find(head, /^note$/),
    wnote: find(head, /^week note$/),
  };
  if (C.week < 0 || C.day < 0 || C.type < 0) return null;
  const weeks = [];
  let last = null;
  for (const r of rows.slice(h + 1)) {
    const wk = norm(r[C.week]);
    if (!wk) continue;
    if (wk !== last) {
      weeks.push({ date: r[C.date] ?? '', phase: norm(r[C.phase]), note: norm(r[C.wnote]), sessions: [] });
      last = wk;
    }
    const day = WEEKDAYS.indexOf(low(r[C.day]).slice(0, 3));
    const text = norm(r[C.type]);
    if (day < 0 || !text) continue;
    const label = Object.keys(TYPE_LABEL).find(k => low(TYPE_LABEL[k]) === low(text));
    const type = label || typeOf(text) || 'other';
    weeks[weeks.length - 1].sessions.push({
      type, day, km: RUN_TYPES.includes(type) ? amount(r[C.km] ?? '') || null : null,
      min: Math.round(amount(r[C.min] ?? '') || 0) || null, note: norm(r[C.note]),
    });
  }
  // Usual days: every day used in at least a third of the training weeks (or else the most used one).
  const active = weeks.filter(w => w.sessions.length);
  const used = WEEKDAYS.map((_, d) => active.filter(w => w.sessions.some(x => x.day === d)).length);
  const days = used.map((n, d) => (n && n * 3 >= active.length ? d : -1)).filter(d => d >= 0);
  if (!days.length) days.push(Math.max(0, used.indexOf(Math.max(...used))));
  for (const w of weeks) {
    const free = days.map((d, slot) => ({ d, slot }));
    const take = (test) => { const i = free.findIndex(test); return i < 0 ? null : free.splice(i, 1)[0].slot; };
    for (const s of w.sessions) s.slot = take(f => f.d === s.day);
    // Same number of sessions as usual, on other days: the usual sessions, moved.
    if (w.sessions.length === days.length) for (const s of w.sessions) s.slot ??= take(() => true);
    for (const s of w.sessions) if (s.slot !== null && days[s.slot] === s.day) s.day = null;
  }
  return { days, weeks };
}

function commonCols(head) {
  return {
    week: find(head, /^(wk|week|week #|week no\.?)$/),
    date: find(head, /week of|dates?$|^start/),
    phase: find(head, /^phase$/),
    note: [find(head, /goal/), find(head, /focus/), find(head, /^(notes?|comments?)$/)].find(i => i >= 0) ?? -1,
  };
}

function readNumbered(rows, h) {
  const head = rows[h].map(low);
  const slots = [];
  head.forEach((x, i) => {
    const m = /^(run|session|workout) ?(\d) ?(?:\(?(km|distance)\)?)?$/.exec(x) || /^(optional) ?\(?(km)\)?$/.exec(x);
    if (!m || slots.length >= 7) return;
    const key = m[1] === 'optional' ? 'optional' : `${m[1]} ${m[2]}`;
    const type = head.findIndex((y, j) => j !== i && y.startsWith(key) && /type|note/.test(y));
    slots.push({ km: i, type });
  });
  if (!slots.length) return null;
  const C = commonCols(head);
  const weeks = [];
  for (const r of rows.slice(h + 1)) {
    const wk = r[C.week], date = r[C.date] ?? '';
    if (!(amount(wk ?? '') !== null || parseDate(date))) continue;
    const sessions = slots.map((c, slot) => {
      const km = amount(r[c.km] ?? ''), text = norm(r[c.type]);
      if (km === 0) return null;
      if (km === null && (!text || SKIP.test(text))) return null;
      const type = (SKIP.test(text) ? null : typeOf(text)) || 'easy';
      const isRun = RUN_TYPES.includes(type);
      return { slot, day: null, type, km: isRun ? km : null, min: null, note: SKIP.test(text) ? '' : noteFrom(text, type) };
    }).filter(Boolean);
    weeks.push({ date, phase: norm(r[C.phase]), note: norm(r[C.note]), sessions });
  }
  return { days: DEFAULT_DAYS.slice(0, slots.length), guessedDays: true, weeks };
}

function readWeekdays(rows, h) {
  const head = rows[h].map(low);
  const cols = [];
  head.forEach((x, i) => {
    const m = /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/.exec(x);
    if (m && cols.length < 7) cols.push({ i, day: WEEKDAYS.indexOf(m[1]), type: /long/.test(x) ? 'long' : null });
  });
  if (cols.length < 2) return null;
  const C = commonCols(head);
  const weeks = [];
  for (const r of rows.slice(h + 1)) {
    const date = r[C.date] ?? '';
    const sessions = cols.map((c, slot) => {
      const s = sessionFromCell(r[c.i] ?? '', c.type);
      return s && { slot, day: null, ...s };
    }).filter(Boolean);
    const numbered = C.week >= 0 && amount(r[C.week] ?? '') !== null;
    if (!numbered && !parseDate(date) && (C.week >= 0 || C.date >= 0 || !sessions.length)) continue;
    weeks.push({ date, phase: norm(r[C.phase]), note: norm(r[C.note]), sessions });
  }
  return { days: cols.map(c => c.day), sundayFirst: cols[0].day === 6, weeks };
}

function readGrid({ sheet, rows }, today, fallbackName) {
  for (let h = 0; h < Math.min(rows.length, 15); h++) {
    for (const read of [readSessions, readNumbered, readWeekdays]) {
      const got = read(rows, h);
      if (!got) continue;
      const weeks = got.weeks.slice(0, 60);
      if (!weeks.some(w => w.sessions.length)) continue;
      const dates = weeks.map((w, i) => ({ raw: w.date, i }));
      const all = weeks.flatMap(w => w.sessions);
      return {
        sheet,
        name: /^(sheet ?\d*|plan|training plan)$/i.test(sheet) ? fallbackName : sheet,
        start_date: planStart(rows.slice(0, h + 1), dates, got.sundayFirst, today),
        days: got.days,
        guessed_days: !!got.guessedDays,   // the file doesn't say which days: ask
        weeks: weeks.map(w => ({ phase: w.phase.slice(0, 30), note: w.note.slice(0, 300), sessions: w.sessions })),
        stats: {
          weeks: weeks.length,
          sessions: all.length,
          no_amount: all.filter(s => RUN_TYPES.includes(s.type) && !s.km && !s.min).length,
        },
      };
    }
  }
  return null;
}

async function readPlanFile(buffer, filename, today = new Date()) {
  const base = norm(String(filename).replace(/\.[a-z]+$/i, '').replace(/[_-]+/g, ' ')).slice(0, 80) || 'Training plan';
  const grids = await readGrids(buffer, filename);
  return grids.map(g => readGrid(g, today, base)).filter(Boolean).slice(0, 10);
}

// ---------- plan → file ----------

async function writePlanFile(plan) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Plan', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: 'Week', width: 7 }, { header: 'Week of', width: 13, style: { numFmt: 'yyyy-mm-dd' } }, { header: 'Phase', width: 12 },
    { header: 'Day', width: 12 }, { header: 'Activity', width: 16 }, { header: 'Km', width: 8 },
    { header: 'Minutes', width: 9 }, { header: 'Note', width: 44 }, { header: 'Week note', width: 44 },
  ];
  ws.getRow(1).font = { bold: true };
  const start = new Date(`${plan.start_date}T00:00:00Z`);
  const first = weekday(start);
  plan.weeks.forEach((w, i) => {
    const lead = [i + 1, new Date(start.getTime() + i * 7 * DAY_MS), w.phase || null];
    const dayOf = (s) => s.day ?? plan.days[s.slot] ?? 0;
    const list = [...w.sessions].sort((a, b) => (dayOf(a) - first + 7) % 7 - (dayOf(b) - first + 7) % 7);
    if (!list.length) ws.addRow([...lead, null, null, null, null, null, w.note || null]);
    list.forEach((s, j) => ws.addRow([...lead, DAY_NAMES[dayOf(s)], TYPE_LABEL[s.type], s.km, s.min, s.note || null, j ? null : w.note || null]));
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { readPlanFile, writePlanFile, RUN_TYPES, OTHER_TYPES, _test: { parseDate, typeOf, sessionFromCell } };
