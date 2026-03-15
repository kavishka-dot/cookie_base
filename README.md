# Privacy-First Analytics Platform

A full-stack, cookie-optional, privacy-aware web analytics platform.

---

## Files

| File | Purpose |
|------|---------|
| `script.js`      | Client tracking script - embed in any website |
| `server.js`      | Event ingestion API + dashboard data API (Node/Express + SQLite) |
| `aggregator.js`  | Aggregation engine - turns raw events into aggregated stats |
| `dashboard.html` | Analytics dashboard - open in browser |
| `package.json`   | Node dependencies |

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Start the API server

```bash
npm start
# → http://localhost:4000
```

### 3. Register your site

```bash
curl -X POST http://localhost:4000/api/sites \
  -H "Content-Type: application/json" \
  -d '{"name":"My Blog","domain":"example.com"}'
```

Response:
```json
{
  "site_id": "abc-123...",
  "api_key": "def456...",
  "message": "Use site_id=\"abc-123...\" in your script tag"
}
```

### 4. Embed the tracking script in your website

```html
<script
  async
  src="http://localhost:4000/script.js"
  data-site="YOUR_SITE_ID"
  data-endpoint="http://localhost:4000/api/event">
</script>
```

Or serve `script.js` as a static file from your own domain.

### 5. Start the aggregator

**Run once** (process a backlog manually):
```bash
npm run aggregate
```

**Run as a daemon** (polls every 10 seconds):
```bash
npm run aggregate:watch
```

> In production, run the aggregator as a systemd service or a cron job every minute.

### 6. Open the dashboard

Open `dashboard.html` in your browser. Enter:
- **Site ID** - from step 3
- **API Key** - from step 3
- **Endpoint** - `http://localhost:4000`

---

## Custom Event Tracking

After embedding the script, call from anywhere in your JS:

```js
analytics.track("signup_clicked")
analytics.track("purchase", { plan: "pro" })
analytics.track("video_play")
```

---

## Consent Management

The script auto-injects a consent banner. You can also control it manually:

```js
analytics.acceptConsent()   // enable tracking + set localStorage flag
analytics.declineConsent()  // stop all tracking
analytics.getConsent()      // returns 'accepted', 'declined', or null
```

Two modes operate automatically:
- **Anonymous mode** (no consent): Only aggregated data, no cookies, session tokens expire in 30 min
- **Consent mode**: Same data + improved session continuity

---

## Architecture

```
Browser → script.js → POST /api/event
                            ↓
                      event_queue (SQLite)
                            ↓
                      aggregator.js (runs separately)
                            ↓
                   analytics_aggregated (SQLite)
                            ↓
              GET /api/dashboard → dashboard.html
```

---

## Privacy Design

- **No persistent cookies** in strict mode
- **Session tokens** expire in 30 minutes and live in `sessionStorage`
- **IP addresses** are used only to detect country, then immediately discarded
- **Sensitive query params** (`email`, `token`, `password`, etc.) are stripped from paths before storage
- **User-agent strings** are simplified to `mobile / desktop / tablet`
- **Raw events are purged** after 2 days; only aggregated counts are kept long-term

---

## Production Notes

- Replace in-memory rate limiter with Redis
- Add GeoIP library (`geoip-lite` or MaxMind) for real country detection
- Serve `script.js` as a static file from a CDN
- Run aggregator as a systemd service or Kubernetes CronJob
- Replace SQLite with PostgreSQL for high-traffic sites
- Add HTTPS and tighten CORS `origin` to your domain
