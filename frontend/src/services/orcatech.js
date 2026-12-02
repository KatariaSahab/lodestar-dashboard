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
  const params = new URLSearchParams({ uid, start: toIST(from), end: toIST(to) });
  const res = await fetch(`${BACKEND_URL}/api/orcatech/${product}?${params}`, {
    headers: { 'ngrok-skip-browser-warning': 'true' }, // bypass the ngrok splash page
  });
  if (!res.ok) throw new Error(`Orcatech ${product.toUpperCase()} request failed: HTTP ${res.status}`);
  const data = await res.json();
  const rows = (Array.isArray(data) ? data : [])
    .map((r) => normalizeRow(product, r))
    .sort((a, b) => (a.date_time || '').localeCompare(b.date_time || ''));
  return product === 'arg' ? withIntervalRain(rows) : rows;
}

/**
 * ARG counters are cumulative: daily_rain_mm runs up through the day (resets at 08:30 IST)
 * and total_rain_mm never resets. Add rain_mm = rain that fell since the previous reading.
 * The first reading in the range has no predecessor, so it gets 0.
 */
function withIntervalRain(rows) {
  let prev = null;
  return rows.map((r) => {
    let rain = 0;
    if (prev) {
      const dTotal = r.total_rain_mm != null && prev.total_rain_mm != null ? r.total_rain_mm - prev.total_rain_mm : null;
      const dDaily = r.daily_rain_mm != null && prev.daily_rain_mm != null ? r.daily_rain_mm - prev.daily_rain_mm : null;
      // Prefer the never-resetting total; fall back to the daily counter if total is missing or reset
      rain = dTotal != null && dTotal >= 0 ? dTotal : dDaily != null && dDaily >= 0 ? dDaily : 0;
    }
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
