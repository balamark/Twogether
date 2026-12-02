// Web Push (手機推播): mirror in-app notifications to the user's phone or
// browser through the standard Push API. On iPhone/iPad this needs iOS 16.4+
// and Twogether added to the Home Screen; Android Chrome and desktop browsers
// work from a normal tab. No Apple developer account is involved — Apple's
// web push service (web.push.apple.com) accepts our VAPID-signed requests.
//
// Config (app.yaml ← GitHub secrets): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY,
// VAPID_SUBJECT (mailto: or https: contact; Apple rejects localhost). Generate
// a key pair once with `npx web-push generate-vapid-keys`. Unset → every call
// no-ops and Settings hides the card, same as LINE.
//
// Payloads are encrypted to the browser's keys (p256dh/auth), so the push
// service relays them without being able to read the text.
//
// Observability: every path logs a structured `push.*` event via lib/logger.

const webpush = require('web-push');
const { logInfo, logWarn, logError } = require('../lib/logger');

const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const SUBJECT = process.env.VAPID_SUBJECT || 'https://twogether.fun';
const SITE = (process.env.FRONTEND_URL || 'https://twogether.fun').replace(/\/$/, '');

// Push services cap payloads at ~4KB after encryption; keep the JSON well
// under that so multi-byte 繁中 text never trips it.
const MAX_TITLE = 120;
const MAX_BODY = 600;
// Give a phone that's off or in airplane mode a day to come back online.
const TTL_SECONDS = 24 * 60 * 60;

let configured = false;
if (PUBLIC_KEY && PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(SUBJECT, PUBLIC_KEY, PRIVATE_KEY);
    configured = true;
  } catch (err) {
    logError('push.vapid.invalid', { err: err.message });
  }
}

function isConfigured() {
  return configured;
}

function getPublicKey() {
  return configured ? PUBLIC_KEY : null;
}

// Only push to our own site: a relative path or an https://twogether.fun URL.
function normalizeUrl(url) {
  if (!url) return '/';
  const s = String(url);
  if (s.startsWith('/')) return s;
  if (s.startsWith(SITE)) return s.slice(SITE.length) || '/';
  return '/';
}

function clip(text, n) {
  const t = (text || '').toString().trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function detectPlatform(userAgent = '') {
  const ua = String(userAgent);
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  // iPadOS reports itself as a Mac; a touch-capable Mac UA is still Safari,
  // so leave it as desktop — the client sends an explicit platform anyway.
  if (/Android/i.test(ua)) return 'android';
  if (/Macintosh|Windows|Linux|CrOS/i.test(ua)) return 'desktop';
  return 'other';
}

async function unreadCount(db, userId) {
  try {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND is_read = false`,
      [userId]
    );
    return r.rows[0]?.n ?? null;
  } catch {
    return null;
  }
}

// Send one payload to one stored subscription row. Returns 'sent' | 'gone' |
// 'failed'. 'gone' rows are deleted by the caller.
async function sendToSubscription(sub, payload) {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      payload,
      { TTL: TTL_SECONDS, urgency: 'normal' }
    );
    return 'sent';
  } catch (err) {
    const status = err.statusCode;
    if (status === 404 || status === 410) return 'gone';
    logWarn('push.send.failed', {
      status,
      host: safeHost(sub.endpoint),
      err: (err.body || err.message || '').toString().slice(0, 300),
    });
    return 'failed';
  }
}

function safeHost(endpoint) {
  try { return new URL(endpoint).host; } catch { return 'invalid'; }
}

// Fire-and-forget mirror of an in-app notification to every device the user
// turned push on for. Safe to call unconditionally at notification sites:
// no-ops when push isn't configured or the user has no subscriptions, and
// never throws.
//   title – notification title (shown bold on the lock screen)
//   body  – the actual content, excerpted
//   url   – where a tap lands (relative path or https://twogether.fun/…)
//   tag   – optional: a newer push with the same tag replaces the older one
async function pushToUser(db, userId, { title, body, url, tag } = {}) {
  if (!configured || !userId || !title) return { sent: 0 };
  try {
    const r = await db.query(
      `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1`,
      [userId]
    );
    if (r.rows.length === 0) {
      logInfo('push.skip', { userId, reason: 'no_subscription' });
      return { sent: 0 };
    }
    const payload = JSON.stringify({
      title: clip(title, MAX_TITLE),
      body: clip(body, MAX_BODY),
      url: normalizeUrl(url),
      tag: tag ? String(tag).slice(0, 64) : undefined,
      badge: await unreadCount(db, userId),
    });

    let sent = 0;
    let gone = 0;
    let failed = 0;
    await Promise.all(r.rows.map(async (sub) => {
      const outcome = await sendToSubscription(sub, payload);
      if (outcome === 'sent') {
        sent++;
        await db.query(
          `UPDATE push_subscriptions SET last_success_at = NOW(), failure_count = 0 WHERE id = $1`,
          [sub.id]
        ).catch(() => {});
      } else if (outcome === 'gone') {
        gone++;
        await db.query(`DELETE FROM push_subscriptions WHERE id = $1`, [sub.id]).catch(() => {});
      } else {
        failed++;
        await db.query(
          `UPDATE push_subscriptions SET failure_count = failure_count + 1 WHERE id = $1`,
          [sub.id]
        ).catch(() => {});
      }
    }));
    logInfo('push.result', { userId, devices: r.rows.length, sent, gone, failed });
    return { sent, gone, failed };
  } catch (err) {
    logWarn('push.mirror_failed', { userId, err: err.message });
    return { sent: 0 };
  }
}

module.exports = {
  isConfigured,
  getPublicKey,
  detectPlatform,
  normalizeUrl,
  pushToUser,
};
