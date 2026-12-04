// frontend/src/services/orcatech.js
// Calls YOUR backend (server.js), which holds the Orcatech login.

// VITE_LODESTAR_BACKEND_URL is shared with InternalAccess.jsx, which sets it to
// the SFTP endpoint (".../api/files"). Strip that suffix to get the server root.
const BACKEND_URL = (import.meta.env.VITE_LODESTAR_BACKEND_URL || '')
  .replace(/\/+$/, '')
  .replace(/\/api\/files$/, '');

// Date -> "yyyy-MM-dd HH:mm:ss" in IST (the format Orcatech wants)
export function toIST(date) {
  return date.toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata', hour12: false });
}

// Orcatech timestamp -> ISO string. Bare "yyyy-MM-dd HH:mm:ss" values are IST.
export function parseOrcatechTime(stamp) {
  if (!stamp) return null;
  const s = String(stamp).trim();
  const isoLike = s.includes('T') ? s : s.replace(' ', 'T');
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(isoLike);
  const d = new Date(hasZone ? isoLike : `${isoLike}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const num = (v) => (v == null || v === '' ? null : Number(v));

/**
 * Normalize a raw Orcatech row to the fields the dashboard UI reads
 * (date_time, daily_rain_mm, total_rain_mm, water_level), keeping the originals.
 */
export function normalizeRow(product, r) {
  const base = { ...r, date_time: parseOrcatechTime(r.time_date_stamp ?? r.date_time) };
  if (product === 'arg') {
    return { ...base, daily_rain_mm: num(r.daily_rain_mm), total_rain_mm: num(r.total_rain_mm) };
  }
  return {
    ...base,
    water_level: num(r.calculated_level ?? r.water_level),
    raw_level: num(r.raw_level),
    water_percent_available: num(r.water_percent_available),
  };
}

/**
 * Fetch raw readings for one device, normalized and sorted oldest -> newest.
 * @param {'arg'|'lm'} product
 * @param {string} uid
 * @param {Date} from
 * @param {Date} to
 */
export async function getRawLogs(product, uid, from, to) {
  const data = await backendGet(`/api/orcatech/${product}`, { uid, start: toIST(from), end: toIST(to) });
  return prepareRawRows(product, data);
}

/**
 * Archived readings from the NAS (PostgreSQL), oldest -> newest.
 * bucket 'raw': every reading, same shape as getRawLogs.
 * bucket 'hour': one row per hour with { date_time, readings, aggregated: 'hour' } plus
 *   rain_mm (rain that fell in the hour) for ARG, or water_level (hourly average, mm) for LM.
 */
export async function getArchiveLogs(product, uid, from, to, bucket = 'raw') {
  const data = await backendGet(`/api/archive/${product}`, { uid, start: toIST(from), end: toIST(to), bucket });
  if (bucket === 'raw') return prepareRawRows(product, data);
  return (Array.isArray(data) ? data : []).map((r) => ({
    ...r,
    date_time: parseOrcatechTime(r.time_date_stamp),
    rain_mm: num(r.rain_mm),
    water_level: num(r.calculated_level),
    battery_voltage: num(r.battery_voltage),
    aggregated: 'hour',
  }));
}

async function backendGet(path, query) {
  const res = await fetch(`${BACKEND_URL}${path}?${new URLSearchParams(query)}`, {
    headers: { 'ngrok-skip-browser-warning': 'true' }, // bypass the ngrok splash page
  });
  if (!res.ok) throw new Error(`${path} request failed: HTTP ${res.status}`);
  return res.json();
}

function prepareRawRows(product, data) {
  const rows = (Array.isArray(data) ? data : [])
    .map((r) => normalizeRow(product, r))
    .sort((a, b) => (a.date_time || '').localeCompare(b.date_time || ''));
  return product === 'arg' ? withIntervalRain(rows) : rows;
}

// Largest plausible rain between two consecutive readings from the running total (mm).
// Bigger jumps are counter faults (e.g. Lalmati's total moves in steps of 1000).
export const MAX_TOTAL_STEP_MM = 200;

// Meteorological day (08:30 IST -> 08:30 IST, when the gauge resets its daily counter).
// 08:30 IST = 03:00 UTC, so shift by 3 h and take the UTC date.
const metDay = (iso) => new Date(Date.parse(iso) - 3 * 3600000).toISOString().slice(0, 10);

/**
 * Add rain_mm = rain that fell since the previous reading, from the ARG's two cumulative
 * counters, neither of which is reliable on its own:
 *   - total_rain_mm (never resets) also catches rain that fell while the gauge was offline,
 *     but on some devices it is stuck or jumps by 1000s -> used only for jumps of 0..200 mm.
 *   - daily_rain_mm (resets 08:30 IST) can dip briefly -> counted only when it rises above
 *     the day's highest value so far, so dips never cause double counting.
 * Each reading takes the larger of the two. The first reading has no predecessor: 0.
 * Keep in step with archive.getHourly (backend), which applies the same rule in SQL.
 */
function withIntervalRain(rows) {
  let prev = null;
  let day = null;
  let dayMax = 0;
  return rows.map((r) => {
    const d = r.date_time ? metDay(r.date_time) : day;
    if (d !== day) { day = d; dayMax = 0; }
    let rain = 0;
    if (prev) {
      const fromDaily = r.daily_rain_mm != null ? Math.max(0, r.daily_rain_mm - dayMax) : 0;
      const dTotal = r.total_rain_mm != null && prev.total_rain_mm != null ? r.total_rain_mm - prev.total_rain_mm : null;
      const fromTotal = dTotal != null && dTotal >= 0 && dTotal <= MAX_TOTAL_STEP_MM ? dTotal : 0;
      rain = Math.max(fromDaily, fromTotal);
    }
    if (r.daily_rain_mm != null) dayMax = Math.max(dayMax, r.daily_rain_mm);
    prev = r;
    return { ...r, rain_mm: Math.round(rain * 100) / 100 };
  });
}

// Sensor config type -> Orcatech product
export const productForType = (type) => (type === 'rain_gauge' ? 'arg' : 'lm');

// Shape normalized readings for Recharts
export const argToChart = (rows) =>
  rows.map((r) => ({ time: r.date_time, rain: r.rain_mm }));

export const lmToChart = (rows) =>
  rows.map((r) => ({
    time: r.date_time,
    level: r.water_level,
    rawLevel: r.raw_level,
    waterPct: r.water_percent_available,
  }));
