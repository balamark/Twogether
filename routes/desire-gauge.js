const express = require('express');
const db = require('../database/db');
const { authenticateToken } = require('../middleware/auth');
const { logInfo, logWarn, logError } = require('../lib/logger');
const gauge = require('../lib/desireGauge');

// 想要指數 (desire gauge) — migration 125, logic in lib/desireGauge.js.
//
// Privacy rules, enforced here rather than trusted to the client:
//  - only couples an admin switched on (couples.desire_gauge_enabled) get
//    anything back; everyone else sees { available: false } and no UI;
//  - every write is keyed by the token's user id, so nobody can change their
//    partner's gauge;
//  - a manual reset's note is returned only to its author. The partner gets
//    the reset date and nothing else;
//  - the partner's gauge is returned only while its owner has it turned on.

const router = express.Router();
router.use(authenticateToken);

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function isValidYmd(s) {
  if (typeof s !== 'string' || !YMD.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function fail(res, status, error_code, message) {
  return res.status(status).json({ success: false, error_code, message });
}

function shapeSettings(row, { includeMessage }) {
  const out = {
    enabled: row?.enabled === true,
    cadence_days: row?.cadence_days || gauge.DEFAULT_CADENCE,
    display_name: (row?.display_name || '').trim() || null,
    color: gauge.COLORS.includes(row?.color) ? row.color : gauge.DEFAULT_COLOR,
    started_on: gauge.toYmd(row?.started_on),
  };
  if (includeMessage) out.notify_message = (row?.notify_message || '').trim() || null;
  return out;
}

async function loadGaugeRow(userId) {
  const r = await db.query(`SELECT * FROM desire_gauges WHERE user_id = $1`, [userId]);
  return r.rows[0] || null;
}

async function loadResets(userId, { withNotes }) {
  const r = await db.query(
    `SELECT id, reset_date, note, created_at
       FROM desire_gauge_resets
      WHERE user_id = $1
      ORDER BY reset_date DESC, created_at DESC`,
    [userId]
  );
  return r.rows.map((row) => (withNotes
    ? { id: row.id, reset_date: gauge.toYmd(row.reset_date), note: row.note || null }
    : { reset_date: gauge.toYmd(row.reset_date) }));
}

async function loadCadenceHistory(userId, fallbackRow) {
  const r = await db.query(
    `SELECT effective_from, cadence_days
       FROM desire_gauge_cadence_history
      WHERE user_id = $1
      ORDER BY effective_from ASC`,
    [userId]
  );
  if (r.rows.length > 0) {
    return r.rows.map((row) => ({
      effective_from: gauge.toYmd(row.effective_from),
      cadence_days: Number(row.cadence_days),
    }));
  }
  const started = gauge.toYmd(fallbackRow?.started_on);
  if (started) {
    return [{
      effective_from: started,
      cadence_days: Number(fallbackRow?.cadence_days || gauge.DEFAULT_CADENCE),
    }];
  }
  return [];
}

async function recordCadenceHistory(userId, effectiveFrom, cadenceDays, { overwrite = true } = {}) {
  if (!effectiveFrom) return;
  if (overwrite) {
    await db.query(
      `INSERT INTO desire_gauge_cadence_history (user_id, effective_from, cadence_days)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, effective_from)
       DO UPDATE SET cadence_days = EXCLUDED.cadence_days, updated_at = NOW()`,
      [userId, effectiveFrom, cadenceDays]
    );
  } else {
    await db.query(
      `INSERT INTO desire_gauge_cadence_history (user_id, effective_from, cadence_days)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, effective_from) DO NOTHING`,
      [userId, effectiveFrom, cadenceDays]
    );
  }
}

async function userTz(userId, couple) {
  const r = await db.query(`SELECT timezone FROM users WHERE id = $1`, [userId]);
  return gauge.pickTz(r.rows[0]?.timezone, couple?.primary_timezone);
}

// Gate shared by every write: the admin switch must be on for this couple.
async function requireAvailable(req, res) {
  const couple = await gauge.coupleFor(req.user.id);
  if (!couple || !couple.desire_gauge_enabled) {
    logWarn('desire_gauge.not_available', { userId: req.user.id, hasCouple: Boolean(couple) });
    fail(res, 403, 'DESIRE_GAUGE_NOT_AVAILABLE',
      '想要指數目前是試用功能，只有受邀的伴侶可以使用。想試用的話，可以從選單的「意見回饋」告訴我們。');
    return null;
  }
  return couple;
}

// GET /api/desire-gauge — my settings + resets + cadence history, and my partner's gauge if on.
router.get('/', async (req, res) => {
  const userId = req.user.id;
  try {
    const couple = await gauge.coupleFor(userId);
    if (!couple || !couple.desire_gauge_enabled) {
      return res.json({ success: true, available: false });
    }

    const partnerId = couple.user1_id === userId ? couple.user2_id : couple.user1_id;
    const [myRow, myResets] = await Promise.all([
      loadGaugeRow(userId),
      loadResets(userId, { withNotes: true }),
    ]);
    const myCadenceHistory = await loadCadenceHistory(userId, myRow);

    let partner = null;
    if (partnerId) {
      const partnerRow = await loadGaugeRow(partnerId);
      if (partnerRow?.enabled) {
        const [resets, cadenceHistory, nick] = await Promise.all([
          loadResets(partnerId, { withNotes: false }),
          loadCadenceHistory(partnerId, partnerRow),
          db.query(`SELECT nickname FROM users WHERE id = $1`, [partnerId]),
        ]);
        partner = {
          ...shapeSettings(partnerRow, { includeMessage: false }),
          nickname: nick.rows[0]?.nickname || null,
          resets,
          cadence_history: cadenceHistory,
        };
      }
    }

    res.json({
      success: true,
      available: true,
      paired: Boolean(partnerId),
      me: {
        ...shapeSettings(myRow, { includeMessage: true }),
        resets: myResets,
        cadence_history: myCadenceHistory,
      },
      partner,
    });
  } catch (err) {
    logError('desire_gauge.get_failed', { err: err.message, userId });
    fail(res, 500, 'DESIRE_GAUGE_LOAD_FAILED', '想要指數暫時載入失敗，請重新整理頁面再試一次。');
  }
});

// PUT /api/desire-gauge — change my own settings (any subset of fields).
router.put('/', express.json(), async (req, res) => {
  const userId = req.user.id;
  try {
    const couple = await requireAvailable(req, res);
    if (!couple) return;

    const body = req.body || {};
    const fields = {};

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        return fail(res, 400, 'DESIRE_GAUGE_INVALID', 'enabled 必須是 true 或 false。');
      }
      fields.enabled = body.enabled;
    }
    if (body.cadence_days !== undefined) {
      const n = Number(body.cadence_days);
      if (!Number.isInteger(n) || n < gauge.MIN_CADENCE || n > gauge.MAX_CADENCE) {
        return fail(res, 400, 'DESIRE_GAUGE_CADENCE_RANGE',
          `頻率請填 ${gauge.MIN_CADENCE} 到 ${gauge.MAX_CADENCE} 天之間的整數，例如「每 3 天一次」。`);
      }
      fields.cadence_days = n;
    }
    if (body.display_name !== undefined) {
      const name = body.display_name === null ? '' : String(body.display_name).trim();
      if ([...name].length > gauge.NAME_MAX) {
        return fail(res, 400, 'DESIRE_GAUGE_NAME_TOO_LONG',
          `名稱最多 ${gauge.NAME_MAX} 個字，請縮短一點再儲存。`);
      }
      fields.display_name = name || null;
    }
    if (body.color !== undefined) {
      if (!gauge.COLORS.includes(body.color)) {
        return fail(res, 400, 'DESIRE_GAUGE_COLOR_INVALID', '請從設定裡提供的顏色中選一個。');
      }
      fields.color = body.color;
    }
    if (body.notify_message !== undefined) {
      const msg = body.notify_message === null ? '' : String(body.notify_message).trim();
      if ([...msg].length > gauge.MESSAGE_MAX) {
        return fail(res, 400, 'DESIRE_GAUGE_MESSAGE_TOO_LONG',
          `通知訊息最多 ${gauge.MESSAGE_MAX} 個字，請縮短一點再儲存。`);
      }
      fields.notify_message = msg || null;
    }

    const before = await loadGaugeRow(userId);
    const turningOn = fields.enabled === true && !(before?.enabled);
    const needToday = !before || (fields.cadence_days !== undefined && fields.cadence_days !== before.cadence_days);
    const today = needToday ? gauge.ymdInTz(new Date(), await userTz(userId, couple)) : null;

    const cols = Object.keys(fields);
    const values = cols.map((c) => fields[c]);
    if (!before) {
      // First time creating this user's gauge: pin started_on permanently so
      // turning the display off and back on later restores all past history.
      cols.push('started_on', 'last_notified_release');
      values.push(today, null);
    }

    let row;
    if (!before) {
      const insertCols = ['user_id', ...cols];
      const placeholders = insertCols.map((_, i) => `$${i + 1}`);
      const r = await db.query(
        `INSERT INTO desire_gauges (${insertCols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
        [userId, ...values]
      );
      row = r.rows[0];
      await recordCadenceHistory(userId, gauge.toYmd(row.started_on) || today, row.cadence_days, { overwrite: true });
    } else {
      if (cols.length) {
        const sets = cols.map((c, i) => `${c} = $${i + 2}`);
        const r = await db.query(
          `UPDATE desire_gauges SET ${sets.join(', ')}, updated_at = NOW() WHERE user_id = $1 RETURNING *`,
          [userId, ...values]
        );
        row = r.rows[0];
      } else {
        row = before;
      }
      // Ensure the initial baseline exists before recording a new cadence change.
      if (before.started_on) {
        await recordCadenceHistory(userId, gauge.toYmd(before.started_on), before.cadence_days, { overwrite: false });
      }
      if (fields.cadence_days !== undefined && fields.cadence_days !== before.cadence_days) {
        await recordCadenceHistory(userId, today, row.cadence_days, { overwrite: true });
      }
    }

    const cadenceHistory = await loadCadenceHistory(userId, row);

    logInfo('desire_gauge.settings_saved', {
      userId,
      fields: Object.keys(fields),
      enabled: row.enabled,
      turningOn,
      cadence: row.cadence_days,
      color: row.color,
      customName: Boolean(row.display_name),
      customMessage: Boolean(row.notify_message),
    });
    res.json({
      success: true,
      me: { ...shapeSettings(row, { includeMessage: true }), cadence_history: cadenceHistory },
    });
  } catch (err) {
    logError('desire_gauge.save_failed', { err: err.message, userId });
    fail(res, 500, 'DESIRE_GAUGE_SAVE_FAILED', '想要指數設定沒有存成功，請稍後再試一次；剛才的修改還沒生效。');
  }
});

// POST /api/desire-gauge/resets { reset_date?, note? } — 手動歸零 (my own only).
router.post('/resets', express.json(), async (req, res) => {
  const userId = req.user.id;
  try {
    const couple = await requireAvailable(req, res);
    if (!couple) return;

    const row = await loadGaugeRow(userId);
    if (!row?.enabled) {
      return fail(res, 409, 'DESIRE_GAUGE_OFF',
        '你的想要指數還沒開啟，所以沒有可以歸零的量條。到「設定 → 親密與身體」開啟後就能使用。');
    }

    const tz = await userTz(userId, couple);
    const today = gauge.ymdInTz(new Date(), tz);
    const resetDate = req.body?.reset_date ?? today;
    if (!isValidYmd(resetDate)) {
      return fail(res, 400, 'DESIRE_GAUGE_DATE_INVALID', '日期格式不正確，請用日曆重新選一天。');
    }
    if (resetDate > today) {
      return fail(res, 400, 'DESIRE_GAUGE_DATE_FUTURE', '不能歸零還沒到的日子，請選今天或之前的日期。');
    }
    const note = req.body?.note == null ? '' : String(req.body.note).trim();
    if ([...note].length > gauge.NOTE_MAX) {
      return fail(res, 400, 'DESIRE_GAUGE_NOTE_TOO_LONG', `備註最多 ${gauge.NOTE_MAX} 個字，請縮短一點再儲存。`);
    }

    const r = await db.query(
      `INSERT INTO desire_gauge_resets (user_id, reset_date, note)
       VALUES ($1, $2, $3)
       RETURNING id, reset_date, note`,
      [userId, resetDate, note || null]
    );
    logInfo('desire_gauge.reset_created', { userId, resetDate, hasNote: Boolean(note), backdated: resetDate !== today });
    res.status(201).json({
      success: true,
      reset: { id: r.rows[0].id, reset_date: gauge.toYmd(r.rows[0].reset_date), note: r.rows[0].note || null },
    });
  } catch (err) {
    logError('desire_gauge.reset_failed', { err: err.message, userId });
    fail(res, 500, 'DESIRE_GAUGE_RESET_FAILED', '歸零沒有存成功，量條維持原狀。請稍後再試一次。');
  }
});

// DELETE /api/desire-gauge/resets/:id — undo one of my own resets.
router.delete('/resets/:id', async (req, res) => {
  const userId = req.user.id;
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
    return fail(res, 404, 'DESIRE_GAUGE_RESET_NOT_FOUND', '找不到這筆歸零紀錄，可能已經刪除了。請重新整理日曆看看。');
  }
  try {
    const r = await db.query(
      `DELETE FROM desire_gauge_resets WHERE id = $1 AND user_id = $2 RETURNING id`,
      [req.params.id, userId]
    );
    if (r.rowCount === 0) {
      return fail(res, 404, 'DESIRE_GAUGE_RESET_NOT_FOUND', '找不到這筆歸零紀錄，可能已經刪除了。請重新整理日曆看看。');
    }
    logInfo('desire_gauge.reset_deleted', { userId });
    res.json({ success: true });
  } catch (err) {
    logError('desire_gauge.reset_delete_failed', { err: err.message, userId });
    fail(res, 500, 'DESIRE_GAUGE_RESET_DELETE_FAILED', '歸零紀錄沒有刪除成功，請稍後再試一次。');
  }
});

module.exports = router;
