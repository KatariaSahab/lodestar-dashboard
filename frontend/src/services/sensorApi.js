// Sensor telemetry via the LODESTAR backend's Orcatech proxy (see services/orcatech.js).
import { getRawLogs, productForType } from './orcatech';

// Earliest date queried for "Full History" (the Guwahati network went live in 2025).
const NETWORK_START = Math.floor(new Date('2025-01-01T00:00:00+05:30').getTime() / 1000);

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
    case 'all':
      startTime = NETWORK_START;
      break;
    case '24h':
    default:
      startTime = endTime - 86400;
  }

  return { startTime, endTime };
};

/**
 * Fetches sensor data for a given UID, sensor type and time range (Unix seconds), with TTL caching.
 * Rows are normalized and sorted oldest -> newest.
 */
export const fetchSensorData = async (uid, startTime, endTime, type = 'rain_gauge') => {
  const product = productForType(type);
  const cacheKey = `${product}-${uid}-${startTime}-${endTime}`;
  const now = Date.now();

  const hit = cache.get(cacheKey);
  if (hit && now - hit.timestamp < CACHE_DURATION) return hit.data;

  try {
    const data = await getRawLogs(product, uid, new Date(startTime * 1000), new Date(endTime * 1000));
    cache.set(cacheKey, { data, timestamp: now });
    return data;
  } catch (error) {
    console.error(`[SensorAPI] Error fetching data for ${uid}:`, error);
    throw error;
  }
};

/**
 * Tests a sensor by checking recent telemetry.
 * Returns status: 'online' | 'stale' | 'offline', latest reading date, and data.
 */
export const testSensor = async (uid, type = 'rain_gauge') => {
  const { startTime: startTime24h, endTime } = getRangeTimestamps('24h');

  try {
    // 1. Quick 24h check
    const data24h = await fetchSensorData(uid, startTime24h, endTime, type);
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

    // 2. Fallback check for last 30 days to detect stale sensors vs offline
    const { startTime: startTime30d } = getRangeTimestamps('30d');
    const data30d = await fetchSensorData(uid, startTime30d, endTime, type);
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
