// Structured logging + real-time alerting for user sign-up and login failures.
//
// Purpose: ensure every failed registration or login is logged in a uniform
// Cloud Logging format (matching monitoring/policies/auth-failures.json) AND
// optionally sends an immediate admin alert email (with per-reason cooldown so
// a burst never spams the inbox) whenever interested users hit auth friction
// or backend errors.

const { logWarn, logError } = require('../lib/logger');
const emailService = require('./emailService');

const REASON_LABELS = {
  validation_error: '表單驗證失敗（格式或密碼長度不符）',
  email_already_registered: 'Email 已被註冊（重複註冊）',
  user_not_found: '帳號不存在（查無此 Email）',
  invalid_password: '密碼錯誤',
  server_error: '伺服器內部錯誤（500）',
};

const DEFAULT_COOLDOWN_SEC = 300; // 5 min for 4xx client/credential failures
const SERVER_ERROR_COOLDOWN_SEC = 60; // 1 min for 5xx server outages

// In-memory cooldown tracker: key ("register:server_error") -> lastSentMs
const lastAlertSentAt = new Map();

function maskEmail(email) {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`.slice(0, 120);
}

function getCooldownSeconds(httpStatus) {
  const parsed = parseInt(process.env.AUTH_ALERT_COOLDOWN_SECONDS || '', 10);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return httpStatus >= 500 ? Math.min(parsed, SERVER_ERROR_COOLDOWN_SEC) : parsed;
  }
  return httpStatus >= 500 ? SERVER_ERROR_COOLDOWN_SEC : DEFAULT_COOLDOWN_SEC;
}

function getAlertRecipient() {
  const raw = (process.env.ADMIN_ALERT_EMAIL || '').trim();
  return raw || null;
}

function getAlertConfig() {
  const recipient = getAlertRecipient();
  return {
    emailAlertEnabled: !!(recipient && emailService.isConfigured()),
    recipientConfigured: !!recipient,
    smtpConfigured: emailService.isConfigured(),
    cooldownSeconds: getCooldownSeconds(400),
    serverErrorCooldownSeconds: getCooldownSeconds(500),
    gcpPolicyFile: 'monitoring/policies/auth-failures.json',
  };
}

/**
 * Emit a structured Cloud Logging entry for every register/login failure and
 * trigger a rate-limited admin email alert when configured.
 *
 * Never throws; never logs raw passwords.
 */
function notifyAuthFailure({
  eventType,
  reason,
  httpStatus,
  email = null,
  userId = null,
  ip = null,
  userAgent = null,
  details = null,
}) {
  const emailMasked = maskEmail(email);
  const safeUa = typeof userAgent === 'string' ? userAgent.slice(0, 256) : null;
  const eventName = eventType === 'register' ? 'auth.register.failed' : 'auth.login.failed';
  const severityIsError = httpStatus >= 500;

  const logFields = {
    authAlert: true,
    alertCategory: 'user_acquisition_auth',
    event: eventName,
    eventType,
    reason,
    reasonLabel: REASON_LABELS[reason] || reason,
    httpStatus,
    emailMasked,
    userId: userId || null,
    ip: ip || null,
    userAgent: safeUa,
    ...(details ? { details } : {}),
  };

  // Every failure gets a queryable structured log entry (ERROR for 5xx, WARNING for 4xx).
  if (severityIsError) {
    logError(eventName, logFields);
  } else {
    logWarn(eventName, logFields);
  }

  // Real-time email alert (optional — active when ADMIN_ALERT_EMAIL + SMTP are set).
  const recipient = getAlertRecipient();
  if (!recipient || !emailService.isConfigured()) {
    return { alertSent: false, emailMasked, userAgent: safeUa };
  }

  const cooldownMs = getCooldownSeconds(httpStatus) * 1000;
  const bucketKey = `${eventType}:${reason}`;
  const now = Date.now();
  const prev = lastAlertSentAt.get(bucketKey) || 0;
  if (cooldownMs > 0 && now - prev < cooldownMs) {
    return { alertSent: false, emailMasked, userAgent: safeUa };
  }

  lastAlertSentAt.set(bucketKey, now);

  emailService
    .sendAdminAuthAlert({
      recipientEmail: recipient,
      eventType,
      reason,
      reasonLabel: REASON_LABELS[reason] || reason,
      httpStatus,
      emailMasked,
      ip: ip || 'unknown',
      userAgent: safeUa,
      occurredAt: new Date(now).toISOString(),
    })
    .catch((err) => {
      logError('Failed to send admin auth failure alert email', {
        err: err.message,
        eventType,
        reason,
      });
    });

  return { alertSent: true, emailMasked, userAgent: safeUa };
}

module.exports = {
  REASON_LABELS,
  maskEmail,
  getAlertConfig,
  notifyAuthFailure,
};
