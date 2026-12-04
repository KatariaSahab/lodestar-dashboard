// Sensor telemetry via the LODESTAR backend (see services/orcatech.js):
//   live  = Orcatech proxy (always current)
//   archive = PostgreSQL on the NAS (every reading since the archive began; fast; hourly option)
import { getRawLogs, getArchiveLogs, productForType } from './orcatech';

// Where each range comes from. 24h stays live so "latest" is truly current; longer
// ranges come from the archive, hourly from 30 days up to keep pages light.
const RANGE_SOURCE = {
  '24h': { source: 'live' },
  '7d': { source: 'archive', bucket: 'raw', liveFallback: true },
  '30d': { source: 'archive', bucket: 'hour', liveFallback: true },
  '90d': { source: 'archive', bucket: 'hour', liveFallback: true },
  all: { source: 'archive', bucket: 'hour', liveFallback: false }, // only the archive has it
};

// "All history" asks the archive for everything since this date (before any LODESTAR sensor)
const ALL_HISTORY_START = Date.UTC(2020, 0, 1) / 1000;

// In-memory buffer cache map: Key -> { data, timestamp }
const cache = new Map();
const CACHE_DURATION = 5 * 60 * 1000; // 5 minutes TTL

/**
 * Clear the in-memory cache manually to free up browser memory.
 */
export const clearSensorCache = () => {
  cache.clear();
};

/**
 * Get start and end Unix timestamps (seconds) for common range keys
 */
export const getRangeTimestamps = (rangeKey) => {
  const endTime = Math.floor(Date.now() / 1000);
  let startTime;

  switch (rangeKey) {
    case '7d':
      startTime = endTime - 7 * 86400;
      break;
    case '30d':
      startTime = endTime - 30 * 86400;
      break;
    case '90d':
      startTime = endTime - 90 * 86400;
      break;
    case 'all':
      startTime = ALL_HISTORY_START;
      break;
    case '24h':
    default:
      startTime = endTime - 86400;
  }

  return { startTime, endTime };
};

// Fetch with the range's source; fall back to live Orcatech if the archive is unreachable.
async function fetchFrom({ source, bucket, liveFallback }, product, uid, from, to) {
  if (source === 'live') return getRawLogs(product, uid, from, to);
  try {
    return await getArchiveLogs(product, uid, from, to, bucket);
  } catch (error) {
    if (!liveFallback) throw error;
    console.warn(`[SensorAPI] Archive unavailable for ${uid} (${error.message}); using live Orcatech data`);
    return getRawLogs(product, uid, from, to);
  }
}

async function cached(cacheKey, load) {
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.timestamp < CACHE_DURATION) return hit.data;
  const data = await load();
  cache.set(cacheKey, { data, timestamp: Date.now() });
  return data;
}

/**
 * Sensor data for the dashboard: a UID, sensor type and time range (Unix seconds).
 * rangeKey picks the source (see RANGE_SOURCE): rows are raw readings, or hourly rows
 * marked aggregated: 'hour'. Normalized and sorted oldest -> newest, with TTL caching.
 */
export const fetchSensorData = async (uid, startTime, endTime, type = 'rain_gauge', rangeKey = '24h') => {
  const product = productForType(type);
  const plan = RANGE_SOURCE[rangeKey] || RANGE_SOURCE['24h'];
  try {
    return await cached(`${product}-${uid}-${startTime}-${endTime}-${plan.bucket || 'live'}`, () =>
      fetchFrom(plan, product, uid, new Date(startTime * 1000), new Date(endTime * 1000)));
  } catch (error) {
    console.error(`[SensorAPI] Error fetching data for ${uid}:`, error);
    throw error;
  }
};

/**
 * Every individual reading for a range, for CSV export (never hourly).
 * Archive first for ranges beyond 24h, live Orcatech otherwise or as fallback.
 */
export const fetchSensorReadingsForExport = async (uid, startTime, endTime, type = 'rain_gauge', rangeKey = '24h') => {
  const product = productForType(type);
  const plan = RANGE_SOURCE[rangeKey] || RANGE_SOURCE['24h'];
  const rawPlan = plan.source === 'live' ? plan : { ...plan, bucket: 'raw' };
  return cached(`${product}-${uid}-${startTime}-${endTime}-raw-export`, () =>
    fetchFrom(rawPlan, product, uid, new Date(startTime * 1000), new Date(endTime * 1000)));
};

/**
 * Tests a sensor by checking recent telemetry.
 * Returns status: 'online' | 'stale' | 'offline', latest reading date, and data.
 */
export const testSensor = async (uid, type = 'rain_gauge') => {
  const { startTime: startTime24h, endTime } = getRangeTimestamps('24h');

  try {
    // 1. Quick 24h check
    const data24h = await fetchSensorData(uid, startTime24h, endTime, type, '24h');
    if (data24h.length > 0) {
      const latest = data24h[data24h.length - 1];
      return {
        online: true,
        statusState: 'online',
        data: data24h,
        latestReading: latest,
        lastSeenDate: latest.date_time || null,
      };
    }

    // 2. Fallback check for last 30 days to detect stale sensors vs offline (hourly from the archive: light)
    const { startTime: startTime30d } = getRangeTimestamps('30d');
    const data30d = await fetchSensorData(uid, startTime30d, endTime, type, '30d');
    if (data30d.length > 0) {
      const latest = data30d[data30d.length - 1];
      return {
        online: false,
        statusState: 'stale',
        data: data30d,
        latestReading: latest,
        lastSeenDate: latest.date_time || null,
      };
    }

    // 3. No data at all
    return { online: false, statusState: 'offline', data: [], latestReading: null, lastSeenDate: null };
  } catch (error) {
    return {
      online: false,
      statusState: 'offline',
      data: [],
      latestReading: null,
      lastSeenDate: null,
      error: error.message,
    };
  }
};
