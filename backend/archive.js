// Sensor archive: copies every Orcatech reading into PostgreSQL on the NAS,
// so history survives beyond what the Orcatech API keeps.
//
// - First run backfills ARCHIVE_BACKFILL_DAYS (default 90) in 7-day chunks.
// - Then every ARCHIVE_INTERVAL_MIN (default 15) it fetches from the last sync,
//   re-reading ARCHIVE_OVERLAP_HOURS (default 6) so late uploads are not missed.
// - Each reading is stored whole (jsonb), keyed by Orcatech's sr_no, so re-reads are no-ops.
const { Pool } = require('pg');

const DAY_MS = 86400000;
const CHUNK_MS = 7 * DAY_MS;

// Date <-> "yyyy-MM-dd HH:mm:ss" in IST (Orcatech's format)
const toIST = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ');
const fromIST = (s) => {
    const d = new Date(`${String(s).trim().replace(' ', 'T')}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
};

/** "arg:6909927F,lm:6839A6EB" -> [{ product: 'arg', uid: '6909927F' }, ...] */
function parseSensorList(spec) {
    return (spec || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
        const [product, uid] = s.split(':').map((x) => x.trim());
        if (!['arg', 'lm'].includes(product) || !uid) throw new Error(`Bad ARCHIVE_SENSORS entry: "${s}"`);
        return { product, uid };
    });
}

function createArchive({ databaseUrl, sensors, fetchRaw, intervalMin = 15, backfillDays = 90, overlapHours = 6 }) {
    const pool = new Pool({ connectionString: databaseUrl, max: 5 });
    const status = { startedAt: null, lastRunAt: null, lastRunMs: null, running: false, sensors: {} };

    async function init() {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS sensor_readings (
                product text        NOT NULL,
                uid     text        NOT NULL,
                sr_no   bigint      NOT NULL,
                ts      timestamptz NOT NULL,   -- reading time (Orcatech time_date_stamp, IST)
                data    jsonb       NOT NULL,   -- the full reading as Orcatech returned it
                PRIMARY KEY (product, sr_no)
            );
            CREATE INDEX IF NOT EXISTS sensor_readings_uid_ts ON sensor_readings (uid, ts);
            CREATE TABLE IF NOT EXISTS sensor_sync (
                product      text        NOT NULL,
                uid          text        NOT NULL,
                synced_until timestamptz NOT NULL,
                PRIMARY KEY (product, uid)
            );
        `);
    }

    async function insertRows(product, uid, rows) {
        let inserted = 0;
        const valid = rows
            .map((r) => ({ r, ts: fromIST(r.time_date_stamp) }))
            .filter(({ r, ts }) => ts && r.sr_no != null);
        for (let i = 0; i < valid.length; i += 500) {
            const batch = valid.slice(i, i + 500);
            const params = [];
            const values = batch.map(({ r, ts }, j) => {
                params.push(product, uid, r.sr_no, ts, JSON.stringify(r));
                const b = j * 5;
                return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`;
            });
            const res = await pool.query(
                `INSERT INTO sensor_readings (product, uid, sr_no, ts, data) VALUES ${values.join(',')}
                 ON CONFLICT (product, sr_no) DO NOTHING`,
                params
            );
            inserted += res.rowCount;
        }
        return inserted;
    }

    async function syncSensor({ product, uid }) {
        const now = new Date();
        const { rows } = await pool.query(
            'SELECT synced_until FROM sensor_sync WHERE product = $1 AND uid = $2', [product, uid]);
        let from = rows.length
            ? new Date(rows[0].synced_until.getTime() - overlapHours * 3600000)
            : new Date(now.getTime() - backfillDays * DAY_MS);

        let fetched = 0;
        let inserted = 0;
        while (from < now) {
            const to = new Date(Math.min(from.getTime() + CHUNK_MS, now.getTime()));
            const { status: http, body } = await fetchRaw(product, uid, toIST(from), toIST(to));
            if (http !== 200) throw new Error(`Orcatech HTTP ${http}`);
            const data = JSON.parse(body);
            const list = Array.isArray(data) ? data : [];
            fetched += list.length;
            inserted += await insertRows(product, uid, list);
            // Record progress per chunk, so an interrupted backfill resumes where it stopped
            await pool.query(
                `INSERT INTO sensor_sync (product, uid, synced_until) VALUES ($1, $2, $3)
                 ON CONFLICT (product, uid) DO UPDATE SET synced_until = EXCLUDED.synced_until`,
                [product, uid, to]
            );
            from = to;
        }
        return { fetched, inserted };
    }

    async function runOnce() {
        if (status.running) return;
        status.running = true;
        const t0 = Date.now();
        try {
            for (const s of sensors) { // one sensor at a time: gentle on the Orcatech API
                const key = `${s.product}:${s.uid}`;
                try {
                    const r = await syncSensor(s);
                    status.sensors[key] = { lastSyncAt: new Date().toISOString(), ...r, error: null };
                    if (r.inserted) console.log(`[archive] ${key}: +${r.inserted} new readings (${r.fetched} fetched)`);
                } catch (err) {
                    status.sensors[key] = { ...(status.sensors[key] || {}), lastErrorAt: new Date().toISOString(), error: err.message };
                    console.error(`[archive] ${key} failed: ${err.message}`);
                }
            }
        } finally {
            status.running = false;
            status.lastRunAt = new Date().toISOString();
            status.lastRunMs = Date.now() - t0;
        }
    }

    async function start() {
        // The database container may still be starting: retry init for up to ~2 minutes
        for (let attempt = 1; ; attempt++) {
            try { await init(); break; } catch (err) {
                if (attempt >= 24) throw err;
                console.log(`[archive] waiting for database (${err.message})`);
                await new Promise((r) => setTimeout(r, 5000));
            }
        }
        status.startedAt = new Date().toISOString();
        console.log(`[archive] started: ${sensors.length} sensors, every ${intervalMin} min, backfill ${backfillDays} days`);
        runOnce();
        setInterval(runOnce, intervalMin * 60000);
    }

    /** Archived readings (as Orcatech returned them), oldest first. start/end are IST strings. */
    async function getReadings(product, uid, startIST, endIST) {
        const { rows } = await pool.query(
            `SELECT data FROM sensor_readings
             WHERE product = $1 AND uid = $2 AND ts >= $3 AND ts <= $4
             ORDER BY ts`,
            [product, uid, fromIST(startIST), fromIST(endIST)]
        );
        return rows.map((r) => r.data);
    }

    /**
     * Hourly values, oldest first, as { time_date_stamp: 'yyyy-MM-dd HH:00:00' (IST), readings, ... }.
     * arg: rain_mm = rain that fell in the hour: per reading, the larger of
     *        - the running-total jump, if 0..200 mm (catches rain while the gauge was offline;
     *          larger jumps are counter faults), and
     *        - how far the daily counter rose above that meteorological day's maximum so far
     *          (day = 08:30..08:30 IST; ignores brief dips without double counting).
     *      Same rule as withIntervalRain in frontend/src/services/orcatech.js: keep in step.
     *      Looks back 1 day so the first reading in range has a predecessor.
     * lm:  calculated_level / battery_voltage = hourly averages.
     */
    async function getHourly(product, uid, startIST, endIST) {
        const start = fromIST(startIST);
        const end = fromIST(endIST);
        const hourIST = `to_char(date_trunc('hour', ts AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD HH24:00:00')`;
        const num = (field) => `NULLIF(data->>'${field}', '')::float8`;
        if (product === 'arg') {
            const { rows } = await pool.query(`
                WITH r AS (
                    SELECT ts, ${num('total_rain_mm')} AS total, ${num('daily_rain_mm')} AS daily,
                           date_trunc('day', (ts AT TIME ZONE 'Asia/Kolkata') - interval '8 hours 30 minutes') AS metday
                    FROM sensor_readings
                    WHERE product = 'arg' AND uid = $1 AND ts >= $2::timestamptz - interval '1 day' AND ts <= $3
                ), d AS (
                    SELECT ts,
                        CASE WHEN lag(ts) OVER w IS NULL THEN 0
                             ELSE greatest(
                                 CASE WHEN daily IS NULL THEN 0
                                      ELSE greatest(daily - coalesce(max(daily) OVER day_so_far, 0), 0) END,
                                 CASE WHEN total - lag(total) OVER w BETWEEN 0 AND 200
                                      THEN total - lag(total) OVER w ELSE 0 END)
                        END AS rain
                    FROM r
                    WINDOW w AS (ORDER BY ts),
                           day_so_far AS (PARTITION BY metday ORDER BY ts ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
                )
                SELECT ${hourIST} AS time_date_stamp,
                       round(sum(rain)::numeric, 2)::float8 AS rain_mm,
                       count(*)::int AS readings
                FROM d WHERE ts >= $2
                GROUP BY 1 ORDER BY 1`, [uid, start, end]);
            return rows;
        }
        const { rows } = await pool.query(`
            SELECT ${hourIST} AS time_date_stamp,
                   round(avg(${num('calculated_level')})::numeric, 2)::float8 AS calculated_level,
                   round(avg(${num('battery_voltage')})::numeric, 2)::float8 AS battery_voltage,
                   count(*)::int AS readings
            FROM sensor_readings
            WHERE product = 'lm' AND uid = $1 AND ts >= $2 AND ts <= $3
            GROUP BY 1 ORDER BY 1`, [uid, start, end]);
        return rows;
    }

    async function getStatus() {
        const { rows } = await pool.query(`
            SELECT r.product, r.uid, count(*)::int AS readings, min(r.ts) AS first_reading, max(r.ts) AS last_reading,
                   s.synced_until
            FROM sensor_readings r
            LEFT JOIN sensor_sync s ON s.product = r.product AND s.uid = r.uid
            GROUP BY r.product, r.uid, s.synced_until
            ORDER BY r.product, r.uid`);
        return { ...status, stored: rows };
    }

    return { start, getReadings, getHourly, getStatus };
}

module.exports = { createArchive, parseSensorList };
