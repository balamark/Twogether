// 手機推播 (Web Push) routes used by Settings: read status + the VAPID public
// key, register this device, remove it, and send a test push.
//
// Observability: every path logs a structured `push.*` event (see
// services/webPushService.js for delivery logs).

const express = require('express');
const db = require('../database/db');
const { authenticateToken } = require('../middleware/auth');
const webPushService = require('../services/webPushService');
const { logInfo, logWarn, logError } = require('../lib/logger');

const router = express.Router();

// We only ever POST to the browsers' own push services. Refusing any other
// host keeps a crafted "subscription" from turning the server into a proxy
// that sends requests to arbitrary URLs.
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];
const MAX_DEVICES = 10;
const PLATFORMS = new Set(['ios', 'android', 'desktop', 'other']);

function notConfigured(res) {
  return res.status(503).json({
    success: false,
    error_code: 'PUSH_NOT_CONFIGURED',
    message: '手機推播尚未開放，請先使用 LINE 或 Email 通知',
  });
}

function validSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint : '';
  const p256dh = sub.keys && typeof sub.keys.p256dh === 'string' ? sub.keys.p256dh : '';
  const auth = sub.keys && typeof sub.keys.auth === 'string' ? sub.keys.auth : '';
  if (!endpoint || endpoint.length > 1000 || !p256dh || p256dh.length > 200 || !auth || auth.length > 100) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  return { endpoint, p256dh, auth, host: url.host };
}

router.get('/status', authenticateToken, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, endpoint, platform, created_at, last_success_at
         FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.user.id]
    );
    res.json({
      success: true,
      configured: webPushService.isConfigured(),
      publicKey: webPushService.getPublicKey(),
      devices: r.rows.map((d) => ({
        id: d.id,
        // The client compares this to its own subscription to know whether
        // THIS device is on; it's the user's own data.
        endpoint: d.endpoint,
        platform: d.platform,
        createdAt: d.created_at,
        lastSuccessAt: d.last_success_at,
      })),
    });
  } catch (err) {
    logError('push.status.failed', { err: err.message });
    res.status(500).json({ success: false, message: '無法取得手機推播狀態，請重新整理再試一次' });
  }
});

router.post('/subscribe', authenticateToken, async (req, res) => {
  if (!webPushService.isConfigured()) return notConfigured(res);
  const sub = validSubscription(req.body && req.body.subscription);
  if (!sub) {
    logWarn('push.subscribe.invalid', { userId: req.user.id });
    return res.status(400).json({
      success: false,
      error_code: 'PUSH_INVALID_SUBSCRIPTION',
      message: '這台裝置回傳的推播資料不完整，請重新整理後再開啟一次',
    });
  }
  if (!PUSH_HOSTS.some((re) => re.test(sub.host))) {
    logWarn('push.subscribe.unsupported_service', { userId: req.user.id, host: sub.host });
    return res.status(400).json({
      success: false,
      error_code: 'PUSH_UNSUPPORTED_SERVICE',
      message: '這個瀏覽器的推播服務目前不支援，請改用 Safari、Chrome 或 Firefox',
    });
  }
  const platform = PLATFORMS.has(req.body.platform)
    ? req.body.platform
    : webPushService.detectPlatform(req.get('user-agent'));
  try {
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id = $1 AND endpoint <> $2`,
      [req.user.id, sub.endpoint]
    );
    if (count.rows[0].n >= MAX_DEVICES) {
      logWarn('push.subscribe.device_limit', { userId: req.user.id });
      return res.status(409).json({
        success: false,
        error_code: 'PUSH_DEVICE_LIMIT',
        message: `最多可在 ${MAX_DEVICES} 台裝置開啟推播，請先在舊裝置關閉推播後再試`,
      });
    }
    // An endpoint belongs to one browser profile. If someone logs into a
    // different account on the same phone, the device moves to that account.
    await db.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, platform)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE
         SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
             platform = EXCLUDED.platform, updated_at = NOW(), failure_count = 0`,
      [req.user.id, sub.endpoint, sub.p256dh, sub.auth, platform]
    );
    logInfo('push.subscribed', { userId: req.user.id, platform, host: sub.host });
    res.json({ success: true, message: '這台裝置已開啟推播通知' });
  } catch (err) {
    logError('push.subscribe.failed', { err: err.message });
    res.status(500).json({ success: false, message: '無法開啟推播通知，請稍後再試' });
  }
});

router.post('/unsubscribe', authenticateToken, async (req, res) => {
  const endpoint = req.body && typeof req.body.endpoint === 'string' ? req.body.endpoint : '';
  const id = req.body && typeof req.body.id === 'string' ? req.body.id : '';
  if (!endpoint && !id) {
    return res.status(400).json({
      success: false,
      error_code: 'PUSH_INVALID_SUBSCRIPTION',
      message: '找不到要關閉的裝置，請重新整理後再試',
    });
  }
  try {
    const r = endpoint
      ? await db.query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`, [req.user.id, endpoint])
      : await db.query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND id::text = $2`, [req.user.id, id]);
    logInfo('push.unsubscribed', { userId: req.user.id, removed: r.rowCount });
    res.json({ success: true, message: '已關閉這台裝置的推播通知' });
  } catch (err) {
    logError('push.unsubscribe.failed', { err: err.message });
    res.status(500).json({ success: false, message: '無法關閉推播通知，請稍後再試' });
  }
});

router.post('/test', authenticateToken, async (req, res) => {
  if (!webPushService.isConfigured()) return notConfigured(res);
  try {
    const result = await webPushService.pushToUser(db, req.user.id, {
      title: '🔔 Twogether 推播測試',
      body: '收到這則通知，代表另一半的回覆、邀請和提醒都會即時送到這台裝置。',
      url: '/',
      tag: 'push-test',
    });
    logInfo('push.test', { userId: req.user.id, sent: result.sent || 0 });
    if (!result.sent) {
      return res.status(409).json({
        success: false,
        error_code: 'PUSH_NO_DEVICE',
        message: '目前沒有可以送達的裝置，請在這台裝置重新開啟推播通知',
      });
    }
    res.json({ success: true, sent: result.sent, message: '測試通知已送出，請查看你的裝置' });
  } catch (err) {
    logError('push.test.failed', { err: err.message });
    res.status(500).json({ success: false, message: '測試通知送出失敗，請稍後再試' });
  }
});

module.exports = { router };
