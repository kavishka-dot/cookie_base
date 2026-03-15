/**
 * Privacy-First Analytics — Event Ingestion API
 * Stack: Node.js + Express + SQLite (via better-sqlite3)
 *
 * Install:
 *   npm install express better-sqlite3 cors helmet uuid
 *
 * Run:
 *   node server.js
 */

'use strict';

const express    = require('express');
const Database   = require('better-sqlite3');
const cors       = require('cors');
const helmet     = require('helmet');
const { v4: uuidv4 } = require('uuid');
const path       = require('path');

const app  = express();
const PORT = process.env.PORT || 4000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'analytics.db');

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: '*' })); // Tighten to specific domains in production
app.use(express.json({ limit: '16kb' }));

// ─── Database Setup ───────────────────────────────────────────────────────────
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');  // Better concurrency
db.pragma('synchronous = NORMAL');

db.exec(`
  -- Raw event queue (temporary staging, gets aggregated then cleared)
  CREATE TABLE IF NOT EXISTS event_queue (
    id          TEXT PRIMARY KEY,
    site_id     TEXT NOT NULL,
    event       TEXT NOT NULL,
    path        TEXT NOT NULL,
    referrer    TEXT,
    device      TEXT,
    browser     TEXT,
    country     TEXT,
    session     TEXT,
    consent     TEXT DEFAULT 'anonymous',
    timestamp   TEXT NOT NULL,
    processed   INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  -- Aggregated analytics (permanent, no personal data)
  CREATE TABLE IF NOT EXISTS analytics_aggregated (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id     TEXT NOT NULL,
    date        TEXT NOT NULL,
    event       TEXT NOT NULL,
    path        TEXT NOT NULL,
    referrer    TEXT DEFAULT '',
    device      TEXT DEFAULT '',
    browser     TEXT DEFAULT '',
    country     TEXT DEFAULT '',
    count       INTEGER DEFAULT 1,
    UNIQUE(site_id, date, event, path, referrer, device, browser, country)
  );

  -- Registered sites
  CREATE TABLE IF NOT EXISTS sites (
    id          TEXT PRIMARY KEY,
    name        TEXT,
    domain      TEXT,
    api_key     TEXT UNIQUE NOT NULL,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  -- Indexes
  CREATE INDEX IF NOT EXISTS idx_queue_site      ON event_queue(site_id, processed);
  CREATE INDEX IF NOT EXISTS idx_agg_site_date   ON analytics_aggregated(site_id, date);
  CREATE INDEX IF NOT EXISTS idx_agg_event       ON analytics_aggregated(event);
`);

// ─── Site Registration (simple admin endpoint) ────────────────────────────────
app.post('/api/sites', (req, res) => {
  const { name, domain } = req.body;
  if (!name || !domain) return res.status(400).json({ error: 'name and domain required' });

  const id      = uuidv4();
  const api_key = uuidv4().replace(/-/g, '');

  try {
    db.prepare(`INSERT INTO sites (id, name, domain, api_key) VALUES (?, ?, ?, ?)`)
      .run(id, name, domain, api_key);
    res.json({ site_id: id, api_key, message: `Use site_id="${id}" in your script tag` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Validation ───────────────────────────────────────────────────────────────
const ALLOWED_EVENTS = new Set([
  'pageview','click','signup_clicked','purchase','form_submit',
  'video_play','video_complete','download','search','custom',
]);
const ALLOWED_DEVICES  = new Set(['mobile','desktop','tablet','other']);
const ALLOWED_BROWSERS = new Set(['Chrome','Firefox','Safari','Edge','Opera','Other']);

function validateEvent(body) {
  const errors = [];
  if (!body.site_id || typeof body.site_id !== 'string') errors.push('site_id required');
  if (!body.event   || typeof body.event   !== 'string') errors.push('event required');
  if (!body.path    || typeof body.path    !== 'string') errors.push('path required');
  if (!body.timestamp) errors.push('timestamp required');

  // Coerce unknown values to 'other'
  const event   = ALLOWED_EVENTS.has(body.event)   ? body.event   : 'custom';
  const device  = ALLOWED_DEVICES.has(body.device) ? body.device  : 'other';
  const browser = ALLOWED_BROWSERS.has(body.browser)? body.browser : 'Other';

  return { errors, event, device, browser };
}

// ─── Sensitive Query Param Stripping ─────────────────────────────────────────
const SENSITIVE_PARAMS = ['email','password','token','key','secret','ssn','phone','name','user','uid','id','card','cvv'];

function sanitizePath(rawPath) {
  try {
    const u = new URL(rawPath, 'http://placeholder.local');
    SENSITIVE_PARAMS.forEach(p => u.searchParams.delete(p));
    return u.pathname + (u.search ? u.search : '');
  } catch {
    return '/';
  }
}

function sanitizeReferrer(ref) {
  if (!ref || typeof ref !== 'string') return '';
  try {
    const u = new URL('https://' + ref.replace(/^https?:\/\//, ''));
    return u.hostname.replace(/^www\./, '').slice(0, 100);
  } catch {
    return '';
  }
}

// ─── Rate Limiting (simple in-memory, replace with Redis in prod) ─────────────
const rateLimitMap = new Map();
const RATE_LIMIT   = 60;   // requests
const RATE_WINDOW  = 60_000; // 1 minute

function isRateLimited(ip) {
  const now  = Date.now();
  const key  = `${ip}`;
  const data = rateLimitMap.get(key) || { count: 0, resetAt: now + RATE_WINDOW };
  if (now > data.resetAt) { data.count = 0; data.resetAt = now + RATE_WINDOW; }
  data.count++;
  rateLimitMap.set(key, data);
  return data.count > RATE_LIMIT;
}

// Clean up rate limit map every 5 min
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateLimitMap) { if (now > v.resetAt) rateLimitMap.delete(k); }
}, 300_000);

// ─── Event Ingestion Endpoint ─────────────────────────────────────────────────
app.post('/api/event', (req, res) => {
  // Rate limiting
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'unknown';
  if (isRateLimited(ip)) return res.status(429).json({ error: 'Too many requests' });

  const body = req.body;

  // Validate
  const { errors, event, device, browser } = validateEvent(body);
  if (errors.length) return res.status(400).json({ errors });

  // Sanitize
  const path      = sanitizePath(body.path);
  const referrer  = sanitizeReferrer(body.referrer);
  const session   = typeof body.session === 'string' ? body.session.slice(0, 64) : 'anon';
  const consent   = body.consent === 'yes' ? 'yes' : 'anonymous';
  const timestamp = body.timestamp || new Date().toISOString();

  // NOTE: IP is used for country detection then immediately discarded (not stored)
  // In production, hook in a GeoIP library here (e.g., maxmind/geoip-lite)
  const country = 'unknown'; // Replace: geoip.lookup(ip)?.country || 'unknown'

  try {
    db.prepare(`
      INSERT INTO event_queue
        (id, site_id, event, path, referrer, device, browser, country, session, consent, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      uuidv4(), body.site_id, event, path, referrer, device, browser,
      country, session, consent, timestamp
    );

    // Respond immediately — aggregation is async
    res.status(202).json({ ok: true });
  } catch (err) {
    console.error('DB insert error:', err.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

// ─── Dashboard Data API ───────────────────────────────────────────────────────

// Middleware: require API key for dashboard queries
function requireApiKey(req, res, next) {
  const key = req.headers['x-api-key'];
  if (!key) return res.status(401).json({ error: 'API key required' });
  const site = db.prepare('SELECT * FROM sites WHERE api_key = ?').get(key);
  if (!site) return res.status(403).json({ error: 'Invalid API key' });
  req.site = site;
  next();
}

// GET /api/dashboard?days=30
app.get('/api/dashboard', requireApiKey, (req, res) => {
  const days    = Math.min(parseInt(req.query.days) || 30, 365);
  const site_id = req.site.id;

  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);

  const summary = db.prepare(`
    SELECT
      SUM(count) AS total_pageviews,
      COUNT(DISTINCT date) AS active_days
    FROM analytics_aggregated
    WHERE site_id = ? AND event = 'pageview' AND date >= ?
  `).get(site_id, since);

  const topPages = db.prepare(`
    SELECT path, SUM(count) AS views
    FROM analytics_aggregated
    WHERE site_id = ? AND event = 'pageview' AND date >= ?
    GROUP BY path ORDER BY views DESC LIMIT 10
  `).all(site_id, since);

  const topReferrers = db.prepare(`
    SELECT referrer, SUM(count) AS visits
    FROM analytics_aggregated
    WHERE site_id = ? AND event = 'pageview' AND date >= ? AND referrer != ''
    GROUP BY referrer ORDER BY visits DESC LIMIT 10
  `).all(site_id, since);

  const devices = db.prepare(`
    SELECT device, SUM(count) AS count
    FROM analytics_aggregated
    WHERE site_id = ? AND event = 'pageview' AND date >= ?
    GROUP BY device
  `).all(site_id, since);

  const countries = db.prepare(`
    SELECT country, SUM(count) AS count
    FROM analytics_aggregated
    WHERE site_id = ? AND event = 'pageview' AND date >= ?
    GROUP BY country ORDER BY count DESC LIMIT 10
  `).all(site_id, since);

  const events = db.prepare(`
    SELECT event, SUM(count) AS count
    FROM analytics_aggregated
    WHERE site_id = ? AND date >= ? AND event != 'pageview'
    GROUP BY event ORDER BY count DESC
  `).all(site_id, since);

  const dailyViews = db.prepare(`
    SELECT date, SUM(count) AS views
    FROM analytics_aggregated
    WHERE site_id = ? AND event = 'pageview' AND date >= ?
    GROUP BY date ORDER BY date ASC
  `).all(site_id, since);

  res.json({ summary, topPages, topReferrers, devices, countries, events, dailyViews });
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ Analytics ingestion API running on http://localhost:${PORT}`);
  console.log(`   POST /api/event       — ingest events`);
  console.log(`   POST /api/sites       — register a new site`);
  console.log(`   GET  /api/dashboard   — dashboard data (x-api-key header)`);
});

module.exports = { app, db };
