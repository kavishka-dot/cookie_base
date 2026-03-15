(function () {
  'use strict';

  // ─── Config ────────────────────────────────────────────────────────────────
  const scriptTag = document.currentScript;
  const SITE_ID   = scriptTag?.dataset?.site || 'unknown';
  const ENDPOINT  = scriptTag?.dataset?.endpoint || 'http://localhost:4000/api/event';
  const CONSENT_KEY = 'pa_consent'; // pa = privacy analytics

  // ─── Helpers ───────────────────────────────────────────────────────────────

  function getDeviceCategory() {
    const ua = navigator.userAgent;
    if (/tablet|ipad|playbook|silk/i.test(ua)) return 'tablet';
    if (/mobile|iphone|ipod|android|blackberry|opera mini|iemobile/i.test(ua)) return 'mobile';
    return 'desktop';
  }

  function getBrowserFamily() {
    const ua = navigator.userAgent;
    if (/edg\//i.test(ua))     return 'Edge';
    if (/chrome/i.test(ua))    return 'Chrome';
    if (/firefox/i.test(ua))   return 'Firefox';
    if (/safari/i.test(ua))    return 'Safari';
    if (/opera|opr/i.test(ua)) return 'Opera';
    return 'Other';
  }

  function sanitizePath(url) {
    try {
      const u = new URL(url, location.href);
      // Strip sensitive query params
      const SENSITIVE = ['email','token','password','key','secret','ssn','phone','name','user','uid','id'];
      SENSITIVE.forEach(p => u.searchParams.delete(p));
      return u.pathname + (u.search ? u.search : '');
    } catch {
      return '/';
    }
  }

  function getReferrerDomain() {
    try {
      const ref = document.referrer;
      if (!ref) return '';
      const u = new URL(ref);
      // Don't count same-site referrers
      if (u.hostname === location.hostname) return '';
      return u.hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  }

  // ─── Session token (short-lived, not linked across days) ───────────────────
  function getSessionToken() {
    const KEY = 'pa_session';
    const EXPIRES_MS = 30 * 60 * 1000; // 30 min
    try {
      const raw = sessionStorage.getItem(KEY);
      if (raw) {
        const { token, expires } = JSON.parse(raw);
        if (Date.now() < expires) return token;
      }
      const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem(KEY, JSON.stringify({ token, expires: Date.now() + EXPIRES_MS }));
      return token;
    } catch {
      return 'anon';
    }
  }

  // ─── Consent ───────────────────────────────────────────────────────────────
  function getConsentState() {
    try { return localStorage.getItem(CONSENT_KEY); } catch { return null; }
  }

  function setConsentState(val) {
    try { localStorage.setItem(CONSENT_KEY, val); } catch {}
  }

  // ─── Core send ─────────────────────────────────────────────────────────────
  function sendEvent(eventName, meta = {}) {
    const consent = getConsentState();
    if (consent === 'declined') return; // User explicitly declined

    const payload = {
      site_id:   SITE_ID,
      event:     eventName,
      path:      sanitizePath(location.href),
      referrer:  getReferrerDomain(),
      device:    getDeviceCategory(),
      browser:   getBrowserFamily(),
      session:   getSessionToken(),
      consent:   consent === 'accepted' ? 'yes' : 'anonymous',
      timestamp: new Date().toISOString(),
      ...meta,
    };

    // Use sendBeacon when available (non-blocking, survives page unload)
    const data = JSON.stringify(payload);
    if (navigator.sendBeacon) {
      const blob = new Blob([data], { type: 'application/json' });
      navigator.sendBeacon(ENDPOINT, blob);
    } else {
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: data,
        keepalive: true,
      }).catch(() => {});
    }
  }

  // ─── Auto page-view tracking ───────────────────────────────────────────────
  function trackPageView() {
    sendEvent('pageview');
  }

  // SPA support — track on history push/replace
  const _pushState    = history.pushState.bind(history);
  const _replaceState = history.replaceState.bind(history);

  history.pushState = function (...args) {
    _pushState(...args);
    setTimeout(trackPageView, 0);
  };
  history.replaceState = function (...args) {
    _replaceState(...args);
  };
  window.addEventListener('popstate', () => setTimeout(trackPageView, 0));

  // ─── Public API ────────────────────────────────────────────────────────────
  window.analytics = {
    track(eventName, meta = {}) {
      if (typeof eventName !== 'string' || !eventName.trim()) return;
      sendEvent(eventName.trim().toLowerCase().replace(/\s+/g, '_'), meta);
    },
    acceptConsent() {
      setConsentState('accepted');
    },
    declineConsent() {
      setConsentState('declined');
    },
    getConsent() {
      return getConsentState();
    },
  };

  // ─── Consent banner (auto-inject if no decision yet) ───────────────────────
  function injectConsentBanner() {
    if (getConsentState()) return; // Already decided
    if (document.getElementById('pa-banner')) return;

    const banner = document.createElement('div');
    banner.id = 'pa-banner';
    banner.style.cssText = [
      'position:fixed','bottom:20px','left:50%','transform:translateX(-50%)',
      'background:#1a1a1a','color:#fff','padding:14px 20px','border-radius:10px',
      'font:14px/1.5 system-ui,sans-serif','z-index:999999','display:flex',
      'align-items:center','gap:16px','box-shadow:0 4px 24px rgba(0,0,0,.4)',
      'max-width:520px','width:calc(100% - 40px)',
    ].join(';');

    banner.innerHTML = `
      <span style="flex:1">We collect minimal, anonymous analytics to improve this site.</span>
      <button id="pa-accept" style="background:#4ade80;color:#000;border:none;padding:7px 14px;border-radius:6px;cursor:pointer;font-weight:600;white-space:nowrap">Accept</button>
      <button id="pa-decline" style="background:transparent;color:#aaa;border:1px solid #444;padding:7px 14px;border-radius:6px;cursor:pointer;white-space:nowrap">Decline</button>
    `;

    document.body.appendChild(banner);

    document.getElementById('pa-accept').addEventListener('click', () => {
      window.analytics.acceptConsent();
      banner.remove();
      trackPageView(); // Track now that consent is given
    });
    document.getElementById('pa-decline').addEventListener('click', () => {
      window.analytics.declineConsent();
      banner.remove();
    });
  }

  // ─── Boot ──────────────────────────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      trackPageView();
      injectConsentBanner();
    });
  } else {
    trackPageView();
    injectConsentBanner();
  }

})();
