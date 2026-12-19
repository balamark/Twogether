// 想要指數 (desire gauge) — shared server logic: the settings shape, the date
// math, and the hourly "reached 100%" sweep that notifies the partner.
//
// The level is never stored. For one person:
//   release date = latest of (the couple's latest love_moments day, the
//                  person's latest manual reset, started_on)
//   level(day)   = min((day - release) / cadence_days, 1)
// The frontend mirror is src/utils/desireGauge.ts — keep the two in step.

const db = require('../database/db');
const { mirrorToDevices } = require('../services/deviceNotify');
const lineService = require('../services/lineService');
const { logInfo, logWarn, logError } = require('./logger');

const COLORS = ['sky', 'rosewood', 'berry', 'coral', 'wine', 'fuchsia'];
const DEFAULT_COLOR = 'sky';
const DEFAULT_NAME = '想要指數';
const DEFAULT_CADENCE = 3;
const MIN_CADENCE = 1;
const MAX_CADENCE = 30;
const NAME_MAX = 12;
const MESSAGE_MAX = 80;
const NOTE_MAX = 200;
const FALLBACK_TZ = 'Asia/Taipei';
// Pushes only go out between 09:00 and 22:59 in the recipient's time zone, so
// a fill that lands overnight arrives in the morning instead of at 3 a.m.
const NOTIFY_FROM_HOUR = 9;
const NOTIFY_UNTIL_HOUR = 23;

function isValidTz(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function pickTz(...candidates) {
  return candidates.find(isValidTz) || FALLBACK_TZ;
}

// YYYY-MM-DD of `date` as seen in `tz`.
function ymdInTz(date, tz) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: pickTz(tz), year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function hourInTz(date, tz) {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: pickTz(tz), hour: '2-digit', hourCycle: 'h23' }).format(date);
  return Number(h);
}

// Postgres DATE columns arrive as JS Dates (local midnight) or strings.
function toYmd(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function ymdToUtcMs(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function addDaysYmd(ymd, n) {
  const d = new Date(ymdToUtcMs(ymd) + n * 86400000);
  return d.toISOString().slice(0, 10);
}

function daysBetween(laterYmd, earlierYmd) {
  return Math.round((ymdToUtcMs(laterYmd) - ymdToUtcMs(earlierYmd)) / 86400000);
}

function maxYmd(...values) {
  return values.filter(Boolean).map(toYmd).sort().pop() || null;
}

function levelOn(dayYmd, releaseYmd, cadenceDays) {
  if (!releaseYmd) return 0;
  const since = daysBetween(dayYmd, releaseYmd);
  if (since <= 0) return 0;
  return Math.min(since / cadenceDays, 1);
}

function displayNameOf(row) {
  const name = (row?.display_name || '').trim();
  return name || DEFAULT_NAME;
}

function defaultMessage(name) {
  return `${name}到達 100% 了 💧`;
}

// Is the admin switch on for this user's couple? Returns the couple row or null.
async function coupleFor(userId) {
  const r = await db.query(
    `SELECT id, user1_id, user2_id, desire_gauge_enabled, primary_timezone
       FROM couples
      WHERE user1_id = $1 OR user2_id = $1
      LIMIT 1`,
    [userId]
  );
  return r.rows[0] || null;
}

// The couple's latest record day (in tz), or null.
async function latestMomentYmd(coupleId, tz) {
  if (!coupleId) return null;
  const r = await db.query(
    `SELECT MAX((moment_date AT TIME ZONE $2)::date) AS d
       FROM love_moments
      WHERE couple_id = $1 AND moment_date <= NOW()`,
    [coupleId, pickTz(tz)]
  );
  return toYmd(r.rows[0]?.d);
}

async function latestResetYmd(userId) {
  const r = await db.query(
    `SELECT MAX(reset_date) AS d FROM desire_gauge_resets WHERE user_id = $1`,
    [userId]
  );
  return toYmd(r.rows[0]?.d);
}

// ---------------------------------------------------------------------------
// Hourly sweep: tell the partner when someone's gauge reaches 100%.
// Driven by App Engine cron (cron.yaml → GET /api/internal/cron/desire-gauge).
// Once per fill: last_notified_release remembers which release date was told.
// ---------------------------------------------------------------------------
async function sweepFullGauges({ now = new Date() } = {}) {
  const stats = { checked: 0, notified: 0, waitingForDaytime: 0 };
  let rows;
  try {
    const r = await db.query(
      `SELECT g.user_id, g.cadence_days, g.display_name, g.notify_message,
              g.started_on, g.last_notified_release,
              c.id AS couple_id, c.primary_timezone,
              CASE WHEN c.user1_id = g.user_id THEN c.user2_id ELSE c.user1_id END AS partner_id,
              owner.nickname AS owner_nickname,
              partner.timezone AS partner_timezone
         FROM desire_gauges g
         JOIN couples c ON (c.user1_id = g.user_id OR c.user2_id = g.user_id)
         JOIN users owner ON owner.id = g.user_id
         JOIN users partner ON partner.id = CASE WHEN c.user1_id = g.user_id THEN c.user2_id ELSE c.user1_id END
        WHERE g.enabled = TRUE
          AND c.desire_gauge_enabled = TRUE
          AND c.user2_id IS NOT NULL`
    );
    rows = r.rows;
  } catch (err) {
    logError('desire_gauge.sweep_query_failed', { err: err.message });
    throw err;
  }

  for (const row of rows) {
    stats.checked += 1;
    try {
      const tz = pickTz(row.partner_timezone, row.primary_timezone);
      const today = ymdInTz(now, tz);
      const release = maxYmd(
        await latestMomentYmd(row.couple_id, tz),
        await latestResetYmd(row.user_id),
        row.started_on
      );
      if (!release) continue;
      if (levelOn(today, release, row.cadence_days) < 1) continue;
      if (toYmd(row.last_notified_release) === release) continue; // already told for this fill

      const hour = hourInTz(now, tz);
      if (hour < NOTIFY_FROM_HOUR || hour >= NOTIFY_UNTIL_HOUR) {
        stats.waitingForDaytime += 1;
        continue;
      }

      // Claim this fill first so two overlapping runs can't both send it.
      const claim = await db.query(
        `UPDATE desire_gauges
            SET last_notified_release = $2, updated_at = NOW()
          WHERE user_id = $1
            AND last_notified_release IS DISTINCT FROM $2::date
          RETURNING user_id`,
        [row.user_id, release]
      );
      if (claim.rowCount === 0) continue;

      const name = displayNameOf(row);
      const nickname = row.owner_nickname || '你的另一半';
      const message = (row.notify_message || '').trim() || defaultMessage(name);
      const title = `💧 ${nickname}的${name}滿了`;

      try {
        await db.query(
          `INSERT INTO notifications (user_id, notification_type, title, content, related_user_id, priority)
           VALUES ($1, 'desire_gauge_full', $2, $3, $4, 2)`,
          [row.partner_id, title.slice(0, 200), message.slice(0, 2000), row.user_id]
        );
      } catch (err) {
        logWarn('desire_gauge.notification_insert_failed', { err: err.message, userId: row.user_id });
      }

      mirrorToDevices(db, row.partner_id, {
        line: `💧 Twogether｜${nickname}的${name}滿了\n「${lineService.excerpt(message)}」\n👉 https://twogether.fun`,
        title,
        body: message,
        url: '/',
        tag: `desire-gauge-${row.user_id}`,
      });

      stats.notified += 1;
      logInfo('desire_gauge.full_notified', {
        userId: row.user_id, partnerId: row.partner_id, release, cadence: row.cadence_days,
        customMessage: Boolean((row.notify_message || '').trim()),
      });
    } catch (err) {
      logWarn('desire_gauge.sweep_row_failed', { err: err.message, userId: row.user_id });
    }
  }

  logInfo('desire_gauge.sweep_done', stats);
  return stats;
}

module.exports = {
  COLORS,
  DEFAULT_COLOR,
  DEFAULT_NAME,
  DEFAULT_CADENCE,
  MIN_CADENCE,
  MAX_CADENCE,
  NAME_MAX,
  MESSAGE_MAX,
  NOTE_MAX,
  pickTz,
  ymdInTz,
  toYmd,
  addDaysYmd,
  levelOn,
  maxYmd,
  displayNameOf,
  defaultMessage,
  coupleFor,
  latestMomentYmd,
  latestResetYmd,
  sweepFullGauges,
};
