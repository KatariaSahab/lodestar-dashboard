require('dotenv').config();
const express = require('express');
const cors = require('cors');
const Client = require('ssh2-sftp-client');

const app = express();
const PORT = process.env.PORT || 3000;

// Expose range headers so geotiff.js (GeoTIFF.fromUrl) can read COGs in pieces cross-origin
app.use(cors({ exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'] }));
app.use(express.json());

// =====================================================================
// DATASETS (read-only): map rasters, forecast images, etc. from the NAS.
// DATA_DIR is a NAS shared folder mounted into the container (see docker-compose.yml).
// GET /api/data/sentinel_cog/2023-06-11_cog.tiff  (supports HTTP Range requests)
// =====================================================================
const DATA_DIR = process.env.DATA_DIR || '/data';
app.use('/api/data', express.static(DATA_DIR, {
    dotfiles: 'deny',      // never serve hidden files (.env, .ssh, ...)
    index: false,          // no directory listings
    fallthrough: false,    // missing file -> 404 here, not the other routes
    maxAge: '1d',
    acceptRanges: true,
}));

// Basic health check for Render/Hosting
app.get('/', (req, res) => {
    res.send('LODESTAR SFTP Bridge Service is running.');
});

// Helper function to extract credentials dynamically from the request headers or query params
const getCredentials = (req) => {
    return {
        // Fallback to internal IP if not provided
        host: process.env.SFTP_HOST || '172.17.1.141',
        port: process.env.SFTP_PORT || 2022,
        username: req.headers['x-sftp-username'] || req.query.username,
        password: req.headers['x-sftp-password'] || req.query.password,
    };
};

// Configured directory path on the SFTP server
const sftpDirectory = process.env.SFTP_DIRECTORY || '/';

app.get('/api/files', async (req, res) => {
    console.log(`[${new Date().toISOString()}] Incoming request: GET /api/files`);
    const sftpConfig = getCredentials(req);

    if (!sftpConfig.username || !sftpConfig.password) {
        return res.status(401).json({ error: 'SFTP credentials required. Please provide x-sftp-username and x-sftp-password headers (or username and password query parameters).' });
    }

    const sftp = new Client();
    try {
        await sftp.connect({
            ...sftpConfig,
            readyTimeout: 30000, // Increase to 30s for slow VPN handshakes
            retries: 2,          // Attempt a couple of retries
            retry_delay: 1000
        });
        const cwd = await sftp.cwd();
        console.log(`\n--- SFTP LOGIN SUCCESS ---`);
        console.log(`Current Working Directory (CWD): ${cwd}`);
        console.log(`Target Directory requested: ${sftpDirectory}`);

        // Attempt to list the target directory
        let fileList = await sftp.list(sftpDirectory);
        console.log(`Result: Found ${fileList.length} items in ${sftpDirectory}.`);

        let diagnosticInfo = {
            cwd,
            requestedDir: sftpDirectory,
            foundCount: fileList.length,
            rootListing: []
        };

        // If the target is empty, do a diagnostic check of other common roots
        if (fileList.length === 0) {
            console.log(`\nDiagnostic: ${sftpDirectory} was empty. Checking root / ...`);
            try {
                const rootList = await sftp.list('/');
                diagnosticInfo.rootListing = rootList.map(f => `${f.type === 'd' ? '[DIR]' : '[FILE]'} ${f.name}`);
                console.log(`Root / contains ${rootList.length} items.`);

                // If the root has items, you might want to switch to it temporarily
                if (rootList.length > 0) {
                    fileList = rootList;
                }
            } catch (e) {
                diagnosticInfo.rootError = e.message;
                console.log(`Diagnostic Root / failed: ${e.message}`);
            }
        }

        // Wrap the response so the frontend can still use it but we get info too
        res.json({
            files: fileList,
            diag: diagnosticInfo
        });
    } catch (err) {
        console.error('SFTP List Error:', err);
        // Explicitly check for authentication failures
        if (err.level === 'client-authentication' || (err.message && (err.message.includes('Authentication failure') || err.message.includes('getConnection')))) {
            return res.status(401).json({
                error: 'Invalid SFTP Credentials',
                details: 'Please check your username and password.'
            });
        }

        if (
            (err.code && ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH'].includes(err.code)) ||
            (err.message && /timeout|timed out|time out|handshake|unreachable/i.test(err.message))
        ) {
            res.status(503).json({ error: 'VPN or Server unreachable' });
        } else {
            res.status(500).json({ error: 'Failed to connect/list files from SFTP server', details: err.message });
        }
    } finally {
        await sftp.end();
    }
});

app.get('/api/files/download', async (req, res) => {
    const { filename } = req.query;
    if (!filename) {
        return res.status(400).json({ error: 'Filename query parameter is required' });
    }

    const sftpConfig = getCredentials(req);
    if (!sftpConfig.username || !sftpConfig.password) {
        return res.status(401).json({ error: 'SFTP credentials required. Please provide x-sftp-username and x-sftp-password headers (or username and password query parameters).' });
    }

    const sftp = new Client();
    try {
        await sftp.connect({
            ...sftpConfig,
            readyTimeout: 30000, // Increase to 30s for slow VPN handshakes
        });
        const remoteFilePath = `${sftpDirectory}/${filename}`.replace(/\/\//g, '/'); // ensure no double slashes

        try {
            const stat = await sftp.stat(remoteFilePath);
            res.setHeader('Content-disposition', `attachment; filename="${filename}"`);
            res.setHeader('Content-type', 'application/octet-stream');
            res.setHeader('Content-Length', stat.size);

            await sftp.get(remoteFilePath, res);
        } catch (statErr) {
            return res.status(404).json({ error: 'File not found on SFTP server', details: statErr.message });
        }
    } catch (err) {
        console.error('SFTP Download Error:', err);
        if (!res.headersSent) {
            if (err.level === 'client-authentication' || (err.message && (err.message.includes('Authentication failure') || err.message.includes('getConnection')))) {
                res.status(401).json({
                    error: 'Invalid SFTP Credentials',
                    details: 'Please check your username and password.'
                });
            } else if (
                (err.code && ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH'].includes(err.code)) ||
                (err.message && /timeout|timed out|time out|handshake|unreachable/i.test(err.message))
            ) {
                res.status(503).json({ error: 'VPN or Server unreachable' });
            } else {
                res.status(500).json({ error: 'Failed to download file from SFTP server', details: err.message });
            }
        }
    } finally {
        await sftp.end();
    }
});

// =====================================================================
// ORCATECH SENSOR API (ARG rain gauge + LM level meter)
// Credentials stay on this server. Set these in backend/.env (or the host's env vars):
//   ORCATECH_BASE_URL=https://cloud.orcatech.co.in
//   ORCATECH_USERNAME=...
//   ORCATECH_PASSWORD=...
//   ORCATECH_ALLOWED_UIDS=6909927F,6839A6EB
// Usage: GET /api/orcatech/arg?uid=6909927F&start=2026-12-01 09:00:00&end=2026-12-01 23:00:00
//        GET /api/orcatech/lm?uid=6839A6EB&start=...&end=...   (times are IST)
// Requires Node 18+ (built-in fetch).
// =====================================================================
const ORCATECH_BASE_URL = process.env.ORCATECH_BASE_URL || 'https://cloud.orcatech.co.in';
const ORCATECH_ALLOWED_UIDS = (process.env.ORCATECH_ALLOWED_UIDS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
const IST_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

let orcatechToken = null; // reused until Orcatech says it has expired
let orcatechLoginPromise = null; // shared so parallel sensor requests log in only once

function orcatechLogin() {
    if (!orcatechLoginPromise) {
        orcatechLoginPromise = doOrcatechLogin().finally(() => { orcatechLoginPromise = null; });
    }
    return orcatechLoginPromise;
}

async function doOrcatechLogin() {
    const r = await fetch(`${ORCATECH_BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            username: process.env.ORCATECH_USERNAME,
            password: process.env.ORCATECH_PASSWORD,
        }),
    });
    if (!r.ok) throw new Error(`Orcatech login failed: HTTP ${r.status}`);
    orcatechToken = (await r.json()).accessToken;
}

async function orcatechRawLogs(product, uid, start, end, retry = true) {
    if (!orcatechToken) await orcatechLogin();
    const r = await fetch(`${ORCATECH_BASE_URL}/api/telemetry/raw-logs/${product}`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${orcatechToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ uid, start_time: start, end_time: end }),
        signal: AbortSignal.timeout(60000),
    });
    if (r.status === 401 && retry) {        // token expired -> sign in again once
        orcatechToken = null;
        return orcatechRawLogs(product, uid, start, end, false);
    }
    return { status: r.status, body: await r.text() };
}

// Shared checks for /api/orcatech/* and /api/archive/*. Returns true if a response was sent.
function rejectBadSensorQuery(req, res) {
    const { product } = req.params;
    const { uid, start, end } = req.query;
    if (!['arg', 'lm'].includes(product)) {
        res.status(400).json({ error: 'Product must be arg or lm' });
        return true;
    }
    if (!uid || !ORCATECH_ALLOWED_UIDS.includes(uid)) {
        res.status(403).json({ error: 'UID not allowed' });
        return true;
    }
    if (!IST_TIME_RE.test(start || '') || !IST_TIME_RE.test(end || '')) {
        res.status(400).json({ error: "start and end must be 'yyyy-MM-dd HH:mm:ss' (IST)" });
        return true;
    }
    return false;
}

app.get('/api/orcatech/:product', async (req, res) => {
    const { product } = req.params;
    const { uid, start, end } = req.query;
    console.log(`[${new Date().toISOString()}] Incoming request: GET /api/orcatech/${product} uid=${uid}`);
    if (rejectBadSensorQuery(req, res)) return;

    try {
        const { status, body } = await orcatechRawLogs(product, uid, start, end);
        res.status(status).type('application/json').send(body);
    } catch (err) {
        console.error('Orcatech Error:', err.message); // never log password or token
        res.status(502).json({ error: 'Orcatech API unreachable' });
    }
});

// =====================================================================
// SENSOR ARCHIVE (PostgreSQL on the NAS). Enabled when DATABASE_URL is set.
//   ARCHIVE_SENSORS=arg:6909927F,lm:6839A6EB,...   which devices to archive
// GET /api/archive/status                      what is stored, last sync per sensor
// GET /api/archive/arg?uid=...&start=...&end=...[&bucket=hour]  archived readings (raw: same shape
//     as /api/orcatech; hour: hourly rain sums / level averages, see archive.getHourly)
// =====================================================================
const { createArchive, parseSensorList } = require('./archive');
let archive = null;

if (process.env.DATABASE_URL) {
    archive = createArchive({
        databaseUrl: process.env.DATABASE_URL,
        sensors: parseSensorList(process.env.ARCHIVE_SENSORS),
        fetchRaw: orcatechRawLogs,
        intervalMin: Number(process.env.ARCHIVE_INTERVAL_MIN) || 15,
        backfillDays: Number(process.env.ARCHIVE_BACKFILL_DAYS) || 90,
        overlapHours: Number(process.env.ARCHIVE_OVERLAP_HOURS) || 6,
    });
    archive.start().catch((err) => console.error('[archive] could not start:', err.message));
} else {
    console.log('[archive] disabled (DATABASE_URL not set)');
}

app.get('/api/archive/status', async (req, res) => {
    if (!archive) return res.status(503).json({ error: 'Archive not enabled' });
    try {
        res.json(await archive.getStatus());
    } catch (err) {
        console.error('Archive status error:', err.message);
        res.status(500).json({ error: 'Archive database unavailable' });
    }
});

app.get('/api/archive/:product', async (req, res) => {
    if (!archive) return res.status(503).json({ error: 'Archive not enabled' });
    if (rejectBadSensorQuery(req, res)) return;
    const { product } = req.params;
    const { uid, start, end, bucket = 'raw' } = req.query;
    if (!['raw', 'hour'].includes(bucket)) {
        return res.status(400).json({ error: 'bucket must be raw or hour' });
    }
    try {
        res.json(bucket === 'hour'
            ? await archive.getHourly(product, uid, start, end)
            : await archive.getReadings(product, uid, start, end));
    } catch (err) {
        console.error('Archive query error:', err.message);
        res.status(500).json({ error: 'Archive database unavailable' });
    }
});

app.listen(PORT, () => {
    console.log(`Bridge server running on port ${PORT}`);
});
