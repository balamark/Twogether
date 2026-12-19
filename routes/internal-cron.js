// Scheduled jobs, called by App Engine cron (cron.yaml → Cloud Scheduler).
//
// Who may call:
//  - App Engine cron: it sends `X-Appengine-Cron: true`, a header App Engine
//    strips from every request that comes from outside, so it can be trusted —
//    but only when we are actually running on App Engine (GAE_SERVICE is set).
//  - Anyone holding CRON_SECRET as a Bearer token (tests, a manual re-run).
// Everyone else gets 401. No user data is returned, only counts.

const express = require('express');
const { timingSafeEqualSecret } = require('../middleware/botAuth');
const { logInfo, logWarn, logError } = require('../lib/logger');
const { sweepFullGauges } = require('../lib/desireGauge');

const router = express.Router();

function cronAuth(req, res, next) {
  if (process.env.GAE_SERVICE && req.get('X-Appengine-Cron') === 'true') return next();

  const expected = (process.env.CRON_SECRET || '').trim();
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.get('authorization') || '');
  if (expected && match && timingSafeEqualSecret(match[1], expected)) return next();

  logWarn('cron.unauthorized', { path: req.path, onAppEngine: Boolean(process.env.GAE_SERVICE) });
  return res.status(401).json({
    success: false,
    error_code: 'CRON_UNAUTHORIZED',
    message: '這是排程專用的端點，只接受 App Engine cron 或帶有 CRON_SECRET 的請求。',
  });
}

router.use(cronAuth);

// 想要指數: tell partners whose gauge just reached 100%. Hourly.
router.get('/desire-gauge', async (req, res) => {
  const startedAt = Date.now();
  try {
    const stats = await sweepFullGauges();
    logInfo('cron.desire_gauge.done', { ...stats, ms: Date.now() - startedAt });
    res.json({ success: true, ...stats });
  } catch (err) {
    logError('cron.desire_gauge.failed', { err: err.message });
    res.status(500).json({ success: false, error_code: 'CRON_FAILED', message: '想要指數排程執行失敗，下一次排程會再試。' });
  }
});

module.exports = router;
