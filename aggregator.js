/**
 * Privacy-First Analytics — Aggregation Engine
 *
 * Runs independently of the API server.
 * Reads unprocessed events from event_queue, upserts into analytics_aggregated,
 * then marks events as processed (and optionally purges old raw events).
 *
 * Run once:      node aggregator.js
 * Run as daemon: node aggregator.js --watch   (polls every N seconds)
 *
 * Install: same deps as server.js (better-sqlite3)
 */

'use strict';

const Database = require('better-sqlite3');
const path     = require('path');

const DB_PATH      = process.env.DB_PATH || path.join(__dirname, 'analytics.db');
const POLL_MS      = parseInt(process.env.POLL_MS) || 10_000;   // 10 sec polling interval
const BATCH_SIZE   = parseInt(process.env.BATCH_SIZE) || 500;   // events per batch
const PURGE_AFTER_DAYS = parseInt(process.env.PURGE_DAYS) || 2; // delete raw events older than N days

const WATCH_MODE = process.argv.includes('--watch');

// ─── DB ───────────────────────────────────────────────────────────────────────
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

// Ensure tables exist (safe if server.js already created them)
db.exec(`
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
`);

// ─── Prepared statements ──────────────────────────────────────────────────────
const fetchBatch = db.prepare(`
  SELECT * FROM event_queue
  WHERE processed = 0
  ORDER BY created_at ASC
  LIMIT ?
`);

const markProcessed = db.prepare(`
  UPDATE event_queue SET processed = 1 WHERE id = ?
`);

// UPSERT: increment count if dimension combination already exists for that date
const upsertAgg = db.prepare(`
  INSERT INTO analytics_aggregated
    (site_id, date, event, path, referrer, device, browser, country, count)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT(site_id, date, event, path, referrer, device, browser, country)
  DO UPDATE SET count = count + 1
`);

const purgeOldRaw = db.prepare(`
  DELETE FROM event_queue
  WHERE processed = 1
    AND created_at < datetime('now', ? || ' days')
`);

// ─── Core aggregation logic ───────────────────────────────────────────────────
function extractDate(timestamp) {
  // Use UTC date to keep aggregations consistent
  try {
    return new Date(timestamp).toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function processBatch(events) {
  if (events.length === 0) return 0;

  // Wrap everything in a transaction for atomicity and speed
  const runBatch = db.transaction((batch) => {
    for (const ev of batch) {
      const date     = extractDate(ev.timestamp);
      const path     = ev.path     || '/';
      const referrer = ev.referrer || '';
      const device   = ev.device   || 'other';
      const browser  = ev.browser  || 'Other';
      const country  = ev.country  || 'unknown';

      upsertAgg.run(
        ev.site_id,
        date,
        ev.event,
        path,
        referrer,
        device,
        browser,
        country,
      );

      markProcessed.run(ev.id);
    }
  });

  runBatch(events);
  return events.length;
}

// ─── Purge old raw events ─────────────────────────────────────────────────────
function purgeProcessedEvents() {
  const result = purgeOldRaw.run(`-${PURGE_AFTER_DAYS}`);
  if (result.changes > 0) {
    console.log(`🗑️  Purged ${result.changes} old processed events`);
  }
}

// ─── Stats reporting ──────────────────────────────────────────────────────────
function printStats() {
  const pending = db.prepare('SELECT COUNT(*) as c FROM event_queue WHERE processed = 0').get();
  const agg     = db.prepare('SELECT COUNT(*) as c FROM analytics_aggregated').get();
  const total   = db.prepare('SELECT SUM(count) as s FROM analytics_aggregated').get();
  console.log(`📊 Queue: ${pending.c} pending | Aggregated rows: ${agg.c} | Total events counted: ${total.s || 0}`);
}

// ─── Main loop ────────────────────────────────────────────────────────────────
async function runOnce() {
  const events   = fetchBatch.all(BATCH_SIZE);
  const processed = processBatch(events);

  if (processed > 0) {
    console.log(`✅ Aggregated ${processed} events`);
    printStats();
  }

  purgeProcessedEvents();
  return processed;
}

async function watchLoop() {
  console.log(`👁️  Aggregator running in watch mode (poll every ${POLL_MS}ms)`);
  printStats();

  const tick = async () => {
    try {
      await runOnce();
    } catch (err) {
      console.error('❌ Aggregator error:', err.message);
    }
    setTimeout(tick, POLL_MS);
  };

  tick();
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────
process.on('SIGINT', () => {
  console.log('\n🛑 Aggregator shutting down...');
  db.close();
  process.exit(0);
});

// ─── Entry point ──────────────────────────────────────────────────────────────
if (WATCH_MODE) {
  watchLoop();
} else {
  runOnce().then((n) => {
    console.log(n === 0 ? '✨ No pending events.' : `✅ Done. Processed ${n} events.`);
    printStats();
    db.close();
  });
}
