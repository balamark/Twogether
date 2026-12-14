const express = require('express');
const { body, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const db = require('../database/db');
const { authenticateToken } = require('../middleware/auth');
const { logInfo, logWarn, logError } = require('../lib/logger');
const { logDbError, errorResponseBody } = require('../lib/db-errors');
const { notifyPartnerAction, getPartnerId } = require('../services/notificationService');
const lineService = require('../services/lineService');
const { mirrorToDevices } = require('../services/deviceNotify');
const llmService = require('../services/llmService');
const { resolveAiLimit, countTodayAiUsage, recordAiUsage } = require('../lib/aiUsage');
const { checkLimit, getCoupleIdForUser } = require('../lib/entitlements');
const { creditPositiveInteraction, reverseAutoDeposit } = require('../lib/loveBankAuto');
const momentCheckins = require('../lib/momentCheckins');

const router = express.Router();

// 快速回應 — a record used to be a row nobody could answer. Now each person may
// leave one tap and one sentence on it. Only the KEY is stored; the zh-TW label
// lives here and in MOMENT_REACTIONS (src/content/momentReactions.ts) —
// keep the two lists in sync. The UI shows each as an emoji over its word (a
// Facebook-style 回應 tray); the emoji rides along in the notification so the
// partner sees the feeling before reading it.
const MOMENT_REACTIONS = {
  love: '愛你',
  fire: '意猶未盡',
  hug: '想再抱一次',
  memorable: '很難忘',
};
const MOMENT_REACTION_EMOJI = {
  love: '❤️',
  fire: '🔥',
  hug: '🤗',
  memorable: '✨',
};

// A quick response is a reply, not a diary entry — long thoughts belong in the
// record's own 備註. Matches the note column width in migration 086.
const NOTE_MAX = 80;

// All love moment routes require authentication
router.use(authenticateToken);

// Fetch quick responses for a set of moment ids → { momentId: [row, ...] }.
// Degrades to no responses (rather than failing the list) if the table isn't
// present yet, e.g. a pre-migration environment.
async function fetchResponsesForMoments(momentIds) {
  const map = {};
  if (!momentIds.length) return map;
  try {
    const result = await db.query(
      `SELECT r.moment_id, r.user_id, r.reaction, r.note, r.updated_at,
              u.nickname
         FROM love_moment_responses r
         JOIN users u ON u.id = r.user_id
        WHERE r.moment_id = ANY($1::uuid[])`,
      [momentIds]
    );
    for (const row of result.rows) {
      (map[row.moment_id] = map[row.moment_id] || []).push(row);
    }
  } catch (err) {
    logWarn('Failed to fetch love moment responses', { err: err.message });
  }
  return map;
}

// Digest the raw rows for one moment into "mine" and "theirs". Unlike the wall,
// this keys off the VIEWER rather than the author: both partners can respond to
// a moment, including whoever recorded it.
function digestResponses(rows, viewerId) {
  const shape = (r) => (r
    ? { reaction: r.reaction, note: r.note, nickname: r.nickname, updated_at: r.updated_at }
    : null);
  const list = rows || [];
  return {
    my_response: shape(list.find((r) => r.user_id === viewerId)),
    partner_response: shape(list.find((r) => r.user_id !== viewerId)),
  };
}

// Tell the other half their record got answered. Deliberately NOT routed
// through notifyPartnerAction: that helper always fans out to email, and
// emailing every one-tap chip is how a kind gesture turns into spam.
// In-app + LINE only.
async function notifyResponse(actorId, actorNickname, next, momentId) {
  try {
    const partnerId = await getPartnerId(actorId);
    if (!partnerId) return;

    const who = actorNickname || 'TA';
    const title = '對方回應了你們的記錄';
    const content = next.note
      ? `${who} 說：「${next.note}」`
      : `${who} 給了這則記錄一個「${MOMENT_REACTION_EMOJI[next.reaction] || '💕'} ${MOMENT_REACTIONS[next.reaction]}」`;

    await db.query(
      `INSERT INTO notifications (
         user_id, notification_type, title, content, related_user_id, priority, target_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [partnerId, 'love_moment_response', title, content, actorId, 1, momentId ? String(momentId) : null]
    );

    mirrorToDevices(db, partnerId, {
      line: `💌 Twogether｜${title}\n「${content}」\n👉 https://twogether.fun`,
      title: `💌 ${title}`,
      body: content,
      url: '/',
    });
  } catch (err) {
    logWarn('Failed to notify love moment response', { err: err.message });
  }
}

// Field limits for a record. The record form (src/components/CalendarView.tsx
// RECORD_FIELD_LIMITS) shows the same numbers as character counters, and
// duration / roleplay_script match the column widths from migration 123.
// notes and description are TEXT columns.
const FIELD_LIMITS = {
  notes: 2000,
  description: 2000,
  duration: 150,
  location: 200,
  roleplay_script: 300,
};

const momentFieldValidators = [
  body('notes')
    .optional({ nullable: true })
    .isLength({ max: FIELD_LIMITS.notes })
    .withMessage(`備註最多 ${FIELD_LIMITS.notes} 字，請刪減一些再保存`),
  body('description')
    .optional({ nullable: true })
    .isLength({ max: FIELD_LIMITS.description })
    .withMessage(`「描述你們做了什麼」最多 ${FIELD_LIMITS.description} 字，請刪減一些再保存`),
  body('duration')
    .optional({ nullable: true })
    .isLength({ max: FIELD_LIMITS.duration })
    .withMessage(`時長最多 ${FIELD_LIMITS.duration} 字，請刪減一些再保存`),
  body('location')
    .optional({ nullable: true })
    .isLength({ max: FIELD_LIMITS.location })
    .withMessage(`地點最多 ${FIELD_LIMITS.location} 字，請刪減一些再保存`),
  body('roleplay_script')
    .optional({ nullable: true })
    .isLength({ max: FIELD_LIMITS.roleplay_script })
    .withMessage(`劇本名稱最多 ${FIELD_LIMITS.roleplay_script} 字，請換一個較短的劇本名稱`),
];

// A rejected field is the user's to fix, so name it: the first message says
// which field and what to do (the generic "驗證失敗" left people guessing).
function validationFailure(req, res, route) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  const list = errors.array();
  logWarn('love_moment.validation_failed', {
    route,
    userId: req.user?.id,
    fields: list.map((e) => e.path),
  });
  res.status(400).json({
    success: false,
    error_code: 'VALIDATION_ERROR',
    message: list[0].msg,
    errors: list,
  });
  return true;
}

// The client's own record id, sent with a create so that a retry of the same
// save (an automatic one after a dropped connection, or the person pressing
// 保存 again) finds the record instead of making a second one.
async function findOwnMoment(momentId, userId) {
  const result = await db.query(
    `SELECT lm.id, lm.moment_date, lm.notes, lm.description, lm.duration, lm.location,
            lm.roleplay_script, lm.photo_id, lm.created_at, lm.recorded_by,
            p.file_path AS photo_url
       FROM love_moments lm
       LEFT JOIN photos p ON p.id = lm.photo_id
      WHERE lm.id = $1`,
    [momentId]
  );
  return result.rows[0] || null;
}

// Create love moment
router.post('/', [
  body('moment_date')
    .isISO8601()
    .withMessage('日期或時間格式不正確，請重新選擇日期與時間'),
  body('client_id')
    .optional({ nullable: true })
    .isUUID()
    .withMessage('記錄編號格式不正確，請重新整理頁面後再保存'),
  ...momentFieldValidators,
], async (req, res) => {
  try {
    if (validationFailure(req, res, 'create')) return;

    const userId = req.user.id;
    const {
      moment_date,
      notes,
      description,
      duration,
      location,
      roleplay_script,
      photo_id,
      client_id,
    } = req.body;

    // Same save sent again (retry after a dropped connection): answer with the
    // record that already exists, and skip the coins and notifications that
    // the first request already did.
    if (client_id) {
      const existing = await findOwnMoment(client_id, userId);
      if (existing) {
        if (existing.recorded_by !== userId) {
          logWarn('love_moment.create.client_id_conflict', { momentId: client_id, userId });
          return res.status(409).json({
            success: false,
            error_code: 'MOMENT_ID_CONFLICT',
            message: '這筆記錄無法保存，請重新整理頁面後再試一次',
          });
        }
        logInfo('love_moment.create.deduped', { momentId: client_id, userId });
        const { recorded_by: _recordedBy, ...moment } = existing;
        return res.status(200).json({
          success: true,
          deduped: true,
          message: '愛情時刻記錄成功',
          love_moment: {
            ...moment,
            recorded_by: { id: userId, nickname: req.user.nickname },
          },
        });
      }
    }

    // Find user's couple (optional - users can record even when unpaired)
    const coupleResult = await db.query(
      'SELECT id FROM couples WHERE user1_id = $1 OR user2_id = $1',
      [userId]
    );

    // Allow unpaired users to create records - they can pair later
    const coupleId = coupleResult.rows.length > 0 ? coupleResult.rows[0].id : null;

    // Create love moment
    const momentId = client_id || uuidv4();
    const now = new Date().toISOString();

    // ON CONFLICT covers two copies of the same save racing each other: the
    // one that loses inserts nothing and answers with the winner's record.
    const result = await db.query(`
      INSERT INTO love_moments (
        id, couple_id, recorded_by, moment_date, notes, description,
        duration, location, roleplay_script, photo_id, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (id) DO NOTHING
      RETURNING id, moment_date, notes, description, duration, location, roleplay_script, photo_id, created_at
    `, [
      momentId, coupleId, userId, moment_date, notes || null, description || null,
      duration || null, location || null, roleplay_script || null, photo_id || null, now
    ]);

    if (result.rows.length === 0) {
      const existing = await findOwnMoment(momentId, userId);
      if (!existing || existing.recorded_by !== userId) {
        logWarn('love_moment.create.client_id_conflict', { momentId, userId });
        return res.status(409).json({
          success: false,
          error_code: 'MOMENT_ID_CONFLICT',
          message: '這筆記錄無法保存，請重新整理頁面後再試一次',
        });
      }
      logInfo('love_moment.create.deduped', { momentId, userId, race: true });
      const { recorded_by: _recordedBy, ...moment } = existing;
      return res.status(200).json({
        success: true,
        deduped: true,
        message: '愛情時刻記錄成功',
        love_moment: { ...moment, recorded_by: { id: userId, nickname: req.user.nickname } },
      });
    }

    const moment = result.rows[0];

    // Resolve the photo's display URL so the just-created record shows its
    // photo immediately (the client also has it locally, but keep the response
    // self-consistent with GET).
    let photoUrl = null;
    if (moment.photo_id) {
      const pr = await db.query('SELECT file_path FROM photos WHERE id = $1', [moment.photo_id]);
      photoUrl = pr.rows[0]?.file_path || null;
    }

    logInfo('Love moment created', {
      momentId, coupleId, hasPhoto: !!moment.photo_id, clientId: !!client_id,
      // Lengths only, never the text: shows how full records get without
      // putting anyone's diary into the logs.
      lengths: {
        notes: (notes || '').length,
        description: (description || '').length,
        location: (location || '').length,
        duration: (duration || '').length,
      },
    });
    await creditPositiveInteraction({ actorId: userId, category: 'love_moment', sourceId: momentId });

    // Let the partner know (in-app + LINE + email), best-effort.
    notifyPartnerAction({
      actorId: userId,
      type: 'love_moment_created',
      content: moment.description || moment.notes || moment.location || null,
      targetId: momentId,
    });

    // 感受小調查: ask the partner "剛剛的感覺如何？" two hours from now (only
    // for a moment that just happened; back-filled records stay quiet).
    await momentCheckins.scheduleCheckin({
      momentId, recorderId: userId, coupleId, momentDate: moment.moment_date,
    });

    res.status(201).json({
      success: true,
      message: '愛情時刻記錄成功',
      love_moment: {
        ...moment,
        photo_url: photoUrl,
        recorded_by: {
          id: userId,
          nickname: req.user.nickname
        }
      }
    });

  } catch (error) {
    logDbError('Create love moment failed', error, { userId: req.user?.id, stack: error.stack });
    res.status(500).json({
      ...errorResponseBody('伺服器暫時無法保存這筆記錄，你填的內容都還在，請稍後再按一次保存', error),
      error_code: 'MOMENT_SAVE_FAILED',
    });
  }
});

// Get love moments for couple
router.get('/', async (req, res) => {
  try {
    const userId = req.user.id;
    const { page = 1, month } = req.query;
    // The calendar + stats need the couple's whole history (it used to stop at
    // the default 20, so 總記錄/月平均 under-counted). Capped so a bad param
    // can't ask for the world.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 2000);

    const offset = (page - 1) * limit;

    // Find user's couple (optional for unpaired users)
    const coupleResult = await db.query(
      'SELECT id FROM couples WHERE user1_id = $1 OR user2_id = $1',
      [userId]
    );

    const coupleId = coupleResult.rows.length > 0 ? coupleResult.rows[0].id : null;

    // Build query to include both couple records and individual records
    let whereClause, queryParams;
    let paramIndex = 2;

    if (coupleId) {
      // User has a couple - show both couple records and their individual records
      whereClause = 'WHERE (lm.couple_id = $1 OR (lm.couple_id IS NULL AND lm.recorded_by = $2))';
      queryParams = [coupleId, userId];
      paramIndex = 3;
    } else {
      // User has no couple - only show their individual records
      whereClause = 'WHERE lm.couple_id IS NULL AND lm.recorded_by = $1';
      queryParams = [userId];
    }

    if (month) {
      whereClause += ` AND DATE_TRUNC('month', lm.moment_date) = $${paramIndex}::date`;
      queryParams.push(month + '-01');
      paramIndex++;
    }

    // Get total count
    const countResult = await db.query(
      `SELECT COUNT(*) as total FROM love_moments lm ${whereClause}`,
      queryParams
    );
    const total = parseInt(countResult.rows[0].total);

    // Get love moments with user info
    queryParams.push(parseInt(limit), offset);
    
    const result = await db.query(`
      SELECT
        lm.id, lm.moment_date, lm.notes, lm.description, lm.duration,
        lm.location, lm.roleplay_script, lm.photo_id, lm.created_at,
        p.file_path AS photo_url,
        u.id as recorded_by_id, u.nickname as recorded_by_nickname
      FROM love_moments lm
      JOIN users u ON lm.recorded_by = u.id
      LEFT JOIN photos p ON p.id = lm.photo_id
      ${whereClause}
      ORDER BY lm.moment_date DESC
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `, queryParams);

    // One batched read for the whole page's 快速回應, digested per moment so the
    // UI never has to work out who is who.
    const responsesByMoment = await fetchResponsesForMoments(result.rows.map(r => r.id));
    const checkinsByMoment = await momentCheckins.fetchCheckinsForMoments(result.rows.map(r => r.id));

    const loveMoments = result.rows.map(row => ({
      id: row.id,
      moment_date: row.moment_date,
      notes: row.notes,
      description: row.description,
      duration: row.duration,
      location: row.location,
      roleplay_script: row.roleplay_script,
      photo_id: row.photo_id,
      photo_url: row.photo_url,
      created_at: row.created_at,
      recorded_by: {
        id: row.recorded_by_id,
        nickname: row.recorded_by_nickname
      },
      ...digestResponses(responsesByMoment[row.id], userId),
      ...momentCheckins.digestCheckins(checkinsByMoment[row.id], userId),
    }));

    res.json({
      success: true,
      love_moments: loveMoments,
      total,
      page: parseInt(page),
      limit
    });

    // Deliver any 感受小調查 that came due (no cron — fire-and-forget).
    momentCheckins.sweepDueCheckins();

  } catch (error) {
    logError('Get love moments failed', { err: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      message: '獲取愛情時刻失敗'
    });
  }
});

// Get love moment by ID
router.get('/:id', async (req, res) => {
  try {
    const userId = req.user.id;
    const momentId = req.params.id;

    const result = await db.query(`
      SELECT
        lm.id, lm.moment_date, lm.notes, lm.description, lm.duration,
        lm.location, lm.roleplay_script, lm.photo_id, lm.created_at,
        p.file_path AS photo_url,
        u.id as recorded_by_id, u.nickname as recorded_by_nickname,
        c.id as couple_id
      FROM love_moments lm
      JOIN users u ON lm.recorded_by = u.id
      LEFT JOIN photos p ON p.id = lm.photo_id
      LEFT JOIN couples c ON lm.couple_id = c.id
      WHERE lm.id = $1 AND (
        lm.recorded_by = $2 OR
        (c.id IS NOT NULL AND (c.user1_id = $2 OR c.user2_id = $2))
      )
    `, [momentId, userId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: '找不到指定的愛情時刻'
      });
    }

    const moment = result.rows[0];
    const responsesByMoment = await fetchResponsesForMoments([moment.id]);
    const checkinsByMoment = await momentCheckins.fetchCheckinsForMoments([moment.id]);

    res.json({
      success: true,
      love_moment: {
        id: moment.id,
        moment_date: moment.moment_date,
        notes: moment.notes,
        description: moment.description,
        duration: moment.duration,
        location: moment.location,
        roleplay_script: moment.roleplay_script,
        photo_id: moment.photo_id,
        photo_url: moment.photo_url,
        created_at: moment.created_at,
        recorded_by: {
          id: moment.recorded_by_id,
          nickname: moment.recorded_by_nickname
        },
        ...digestResponses(responsesByMoment[moment.id], userId),
        ...momentCheckins.digestCheckins(checkinsByMoment[moment.id], userId),
      }
    });

  } catch (error) {
    logError('Get love moment failed', { err: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      message: '獲取愛情時刻失敗'
    });
  }
});

// Set, change or clear the caller's 快速回應 on a record. A partial update:
// a field absent from the body is left as it was, so tapping a chip never wipes
// the sentence the same person already left (and vice versa).
router.put('/:id/response', async (req, res) => {
  const userId = req.user.id;
  const momentId = req.params.id;

  try {
    const hasReaction = Object.prototype.hasOwnProperty.call(req.body || {}, 'reaction');
    const hasNote = Object.prototype.hasOwnProperty.call(req.body || {}, 'note');

    const rawReaction = req.body?.reaction;
    const reaction = rawReaction === null || rawReaction === undefined || rawReaction === ''
      ? null
      : String(rawReaction);

    if (reaction !== null && !MOMENT_REACTIONS[reaction]) {
      logWarn('love_moment.response.invalid', { user_id: userId, moment_id: momentId, reaction });
      return res.status(400).json({
        success: false,
        error_code: 'MOMENT_REACTION_INVALID',
        message: '這個回應已經不支援了，請重新選一個心意。',
      });
    }

    const rawNote = req.body?.note;
    const note = typeof rawNote === 'string' ? rawNote.trim() : null;

    if (note && [...note].length > NOTE_MAX) {
      logWarn('love_moment.response.note_too_long', {
        user_id: userId, moment_id: momentId, length: [...note].length,
      });
      return res.status(400).json({
        success: false,
        error_code: 'MOMENT_NOTE_TOO_LONG',
        message: `一句話回應最多 ${NOTE_MAX} 字。想說更多的話，寫進這則記錄的備註裡更適合。`,
      });
    }

    // Same visibility rule as GET /:id — your own record, or one belonging to
    // your couple. A miss is a 404 either way so ids can't be probed.
    const access = await db.query(`
      SELECT lm.id
        FROM love_moments lm
        LEFT JOIN couples c ON lm.couple_id = c.id
       WHERE lm.id = $1 AND (
         lm.recorded_by = $2 OR
         (c.id IS NOT NULL AND (c.user1_id = $2 OR c.user2_id = $2))
       )
    `, [momentId, userId]);

    if (access.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error_code: 'LOVE_MOMENT_NOT_FOUND',
        message: '找不到這則記錄，它可能已經被刪除了。',
      });
    }

    const existing = await db.query(
      'SELECT reaction, note FROM love_moment_responses WHERE moment_id = $1 AND user_id = $2',
      [momentId, userId]
    );
    const current = existing.rows[0] || { reaction: null, note: null };

    // Tapping the chip that's already lit means "take it back".
    let nextReaction = current.reaction;
    if (hasReaction) {
      nextReaction = reaction === null || reaction === current.reaction ? null : reaction;
    }
    let nextNote = current.note;
    if (hasNote) {
      nextNote = note || null;
    }

    const cleared = nextReaction === null && nextNote === null;

    if (cleared) {
      // Never store an empty row — that's what the CHECK in migration 086 guards.
      await db.query(
        'DELETE FROM love_moment_responses WHERE moment_id = $1 AND user_id = $2',
        [momentId, userId]
      );
    } else {
      await db.query(
        `INSERT INTO love_moment_responses (moment_id, user_id, reaction, note)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (moment_id, user_id)
         DO UPDATE SET reaction = EXCLUDED.reaction,
                       note = EXCLUDED.note,
                       updated_at = NOW()`,
        [momentId, userId, nextReaction, nextNote]
      );
    }

    logInfo('love_moment.response.set', {
      user_id: userId,
      moment_id: momentId,
      reaction: nextReaction,
      has_note: !!nextNote,
      cleared,
    });

    // Only something newly given is worth a ping — taking a response back isn't,
    // and neither is re-saving what was already there.
    const changed = nextReaction !== current.reaction || nextNote !== current.note;
    if (!cleared && changed) {
      await notifyResponse(userId, req.user.nickname, { reaction: nextReaction, note: nextNote }, momentId);
    }

    const refreshed = await fetchResponsesForMoments([momentId]);
    res.json({ success: true, ...digestResponses(refreshed[momentId], userId) });

  } catch (error) {
    logDbError('Set love moment response error:', error, { user_id: userId, moment_id: momentId });
    res.status(500).json(errorResponseBody('無法送出回應，請稍後再試一次。', error));
  }
});

// 感受小調查 — answer "剛剛的感覺如何？" for a record. Either partner may
// answer (the scheduled prompt goes to whoever didn't record it). Upsert: a
// second answer replaces the first.
router.put('/:id/checkin', async (req, res) => {
  const userId = req.user.id;
  const momentId = req.params.id;
  try {
    const parsed = momentCheckins.validateAnswer(req.body);
    if (parsed.error_code) {
      logWarn('love_moment.checkin.invalid', { user_id: userId, moment_id: momentId, error_code: parsed.error_code });
      return res.status(400).json({ success: false, error_code: parsed.error_code, message: parsed.message });
    }
    const access = await db.query(`
      SELECT lm.id, lm.recorded_by
        FROM love_moments lm
        LEFT JOIN couples c ON lm.couple_id = c.id
       WHERE lm.id = $1 AND (
         lm.recorded_by = $2 OR
         (c.id IS NOT NULL AND (c.user1_id = $2 OR c.user2_id = $2))
       )
    `, [momentId, userId]);
    if (access.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error_code: 'LOVE_MOMENT_NOT_FOUND',
        message: '找不到這則記錄，它可能已經被刪除了。',
      });
    }
    const { satisfaction, liked, timing, note } = parsed.value;
    const existing = await db.query(
      'SELECT answered_at FROM love_moment_checkins WHERE moment_id = $1 AND user_id = $2',
      [momentId, userId]
    );
    const firstAnswer = !existing.rows[0]?.answered_at;
    await db.query(
      `INSERT INTO love_moment_checkins
         (moment_id, user_id, due_at, notified_at, answered_at, satisfaction, liked, timing, note)
       VALUES ($1, $2, NOW(), NOW(), NOW(), $3, $4, $5, $6)
       ON CONFLICT (moment_id, user_id)
       DO UPDATE SET answered_at = NOW(),
                     dismissed_at = NULL,
                     notified_at = COALESCE(love_moment_checkins.notified_at, NOW()),
                     satisfaction = EXCLUDED.satisfaction,
                     liked = EXCLUDED.liked,
                     timing = EXCLUDED.timing,
                     note = EXCLUDED.note,
                     updated_at = NOW()`,
      [momentId, userId, satisfaction, liked, timing, note]
    );
    logInfo('love_moment.checkin.answered', {
      user_id: userId, moment_id: momentId, satisfaction, liked_count: liked.length, timing, has_note: !!note, first: firstAnswer,
    });

    // Tell whoever recorded it that their partner shared how it felt — the
    // whole point is learning what works for the two of you. In-app + LINE
    // only (never email), and the LINE line carries no intimate detail.
    const recorderId = access.rows[0].recorded_by;
    if (firstAnswer && recorderId && recorderId !== userId) {
      try {
        const who = req.user.nickname || 'TA';
        const title = `${who} 分享了剛剛的感受`;
        // Whole-string copy so middleware/locale.js can translate it; the
        // details (最喜歡 / 時間點) are on the record itself.
        const content = `整體感覺 ${satisfaction}/5，打開記錄看看 TA 最喜歡哪裡、下次想怎麼約`;
        await db.query(
          `INSERT INTO notifications (user_id, notification_type, title, content, related_user_id, priority, target_id)
           VALUES ($1, 'love_moment_checkin_answered', $2, $3, $4, 1, $5)`,
          [recorderId, title, content, userId, String(momentId)]
        );
        mirrorToDevices(db, recorderId, {
          line: `💗 Twogether｜${title}\n打開 App 看看 TA 最喜歡哪裡 👉 https://twogether.fun`,
          title: `💗 ${title}`,
          body: content,
          url: '/',
        });
      } catch (err) {
        logWarn('love_moment.checkin.notify_recorder_failed', { moment_id: momentId, err: err.message });
      }
    }

    const refreshed = await momentCheckins.fetchCheckinsForMoments([momentId]);
    res.json({ success: true, ...momentCheckins.digestCheckins(refreshed[momentId], userId) });
  } catch (error) {
    logDbError('Answer love moment checkin error:', error, { user_id: userId, moment_id: momentId });
    res.status(500).json(errorResponseBody('感受沒有存到，請稍後再試一次；你填的內容還留在畫面上。', error));
  }
});

// 稍後再說 / 這次不填 — hides the prompt for good (no re-fire).
router.post('/:id/checkin/dismiss', async (req, res) => {
  const userId = req.user.id;
  const momentId = req.params.id;
  try {
    const result = await db.query(
      `UPDATE love_moment_checkins
          SET dismissed_at = NOW(), notified_at = COALESCE(notified_at, NOW()), updated_at = NOW()
        WHERE moment_id = $1 AND user_id = $2 AND answered_at IS NULL
        RETURNING moment_id`,
      [momentId, userId]
    );
    logInfo('love_moment.checkin.dismissed', { user_id: userId, moment_id: momentId, found: result.rowCount > 0 });
    res.json({ success: true });
  } catch (error) {
    logDbError('Dismiss love moment checkin error:', error, { user_id: userId, moment_id: momentId });
    res.status(500).json(errorResponseBody('暫時無法關閉這份小調查，請稍後再試。', error));
  }
});

// Update love moment
router.put('/:id', [
  body('moment_date')
    .optional()
    .isISO8601()
    .withMessage('日期或時間格式不正確，請重新選擇日期與時間'),
  ...momentFieldValidators,
], async (req, res) => {
  try {
    if (validationFailure(req, res, 'update')) return;

    const userId = req.user.id;
    const momentId = req.params.id;

    // Check if user owns this love moment
    const ownershipResult = await db.query(`
      SELECT lm.id FROM love_moments lm
      LEFT JOIN couples c ON lm.couple_id = c.id
      WHERE lm.id = $1 AND (
        lm.recorded_by = $2 OR
        (c.id IS NOT NULL AND (c.user1_id = $2 OR c.user2_id = $2))
      )
    `, [momentId, userId]);

    if (ownershipResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: '找不到指定的愛情時刻或您沒有權限修改'
      });
    }

    // Build update query
    const updateFields = [];
    const updateValues = [];
    let paramIndex = 1;

    const allowedFields = [
      'moment_date', 'notes', 'description', 'duration',
      'location', 'roleplay_script', 'photo_id'
    ];

    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        updateFields.push(`${field} = $${paramIndex++}`);
        updateValues.push(req.body[field]);
      }
    });

    if (updateFields.length === 0) {
      return res.status(400).json({
        success: false,
        message: '沒有提供要更新的欄位'
      });
    }

    updateValues.push(momentId);

    await db.query(
      `UPDATE love_moments SET ${updateFields.join(', ')} WHERE id = $${paramIndex}`,
      updateValues
    );

    logInfo('Love moment updated', { momentId });

    notifyPartnerAction({
      actorId: userId,
      type: 'love_moment_updated',
      content: req.body.description || req.body.notes || req.body.location || null,
      targetId: momentId,
    });

    res.json({
      success: true,
      message: '愛情時刻更新成功'
    });

  } catch (error) {
    logError('Update love moment failed', { err: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      message: '更新愛情時刻失敗'
    });
  }
});

// Delete love moment
router.delete('/:id', async (req, res) => {
  try {
    const userId = req.user.id;
    const momentId = req.params.id;

    // Check ownership and delete
    const result = await db.query(`
      DELETE FROM love_moments
      WHERE id = $1 AND (
        recorded_by = $2 OR
        couple_id IN (
          SELECT id FROM couples WHERE user1_id = $2 OR user2_id = $2
        )
      )
      RETURNING id
    `, [momentId, userId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: '找不到指定的愛情時刻或您沒有權限刪除'
      });
    }

    logInfo('Love moment deleted', { momentId });
    await reverseAutoDeposit({ category: 'love_moment', sourceId: momentId });

    notifyPartnerAction({ actorId: userId, type: 'love_moment_deleted' });

    res.json({
      success: true,
      message: '愛情時刻刪除成功'
    });

  } catch (error) {
    logError('Delete love moment failed', { err: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      message: '刪除愛情時刻失敗'
    });
  }
});

// AI-generated 今天你還喜歡他什麼？ questions are cached per couple (or per solo
// user) so a batch is generated ONCE and then served for free forever after —
// re-opening the app, the partner opening it, a cleared browser: none of them
// re-spend a token. Only an explicit「讓 AI 想幾個新的」(regenerate) calls the LLM,
// and even that appends to the same shared, persisted pool.
const APPRECIATION_POOL_CAP = 60;

async function loadAppreciationCache(scopeId) {
  try {
    const r = await db.query(
      `SELECT questions FROM appreciation_question_cache WHERE scope_id = $1 LIMIT 1`,
      [scopeId]
    );
    const q = r.rows[0]?.questions;
    return Array.isArray(q) ? q.filter((s) => typeof s === 'string' && s.trim()) : [];
  } catch (err) {
    logWarn('appreciation.cache.load_failed', { err: err.message });
    return [];
  }
}

// Resolve the cache scope, migrating a solo user's paid-for pool into the couple
// scope when a couple id appears (couple rows are created lazily, so a solo
// batch first lands under userId). Without this, pairing would strand questions
// the user spent a credit to generate. No-op once there's nothing solo-scoped.
async function resolveAppreciationScope(userId) {
  const coupleId = await getCoupleIdForUser(userId);
  if (!coupleId || coupleId === userId) return coupleId || userId;
  try {
    const solo = await loadAppreciationCache(userId);
    if (solo.length > 0) {
      const couple = await loadAppreciationCache(coupleId);
      const seen = new Set(couple);
      const merged = [...couple, ...solo.filter((q) => !seen.has(q))].slice(-APPRECIATION_POOL_CAP);
      await db.query(
        `INSERT INTO appreciation_question_cache (scope_id, questions, provider, model, gen_count)
         VALUES ($1, $2::jsonb, 'migrated', 'migrated', 1)
         ON CONFLICT (scope_id) DO UPDATE SET questions = EXCLUDED.questions, updated_at = NOW()`,
        [coupleId, JSON.stringify(merged)]
      );
      await db.query(`DELETE FROM appreciation_question_cache WHERE scope_id = $1`, [userId]);
    }
  } catch (err) {
    logWarn('appreciation.scope.migrate_failed', { err: err.message });
  }
  return coupleId;
}

// 今天你還喜歡他什麼？ — the "讓 AI 想幾個新的" escape hatch, with a shared cache.
// - regenerate=false (or omitted): return the cached pool, never spending a token
//   (used on load so both partners see the same AI questions for free).
// - regenerate=true: spend one AI credit, append fresh questions to the cache.
router.post('/appreciation-questions', [
  body('avoid').optional().isArray(),
  body('avoid.*').optional().isString().isLength({ max: 200 }),
  body('regenerate').optional().isBoolean(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, message: '格式錯誤，請重新整理後再試', errors: errors.array() });
  }

  const userId = req.user.id;
  const regenerate = !!req.body.regenerate;
  const clientAvoid = Array.isArray(req.body.avoid)
    ? req.body.avoid.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim())
    : [];

  try {
    const scopeId = await resolveAppreciationScope(userId);
    const cached = await loadAppreciationCache(scopeId);

    // Load path: hand back whatever's cached, free. Empty is fine — the client
    // ships its own curated bank and only calls AI when the user asks.
    if (!regenerate) {
      logInfo('appreciation.questions.cache_read', { userId, scopeId, count: cached.length });
      return res.json({ success: true, questions: cached, added: [], cached: true });
    }

    const { tier, limit } = await resolveAiLimit(userId);
    const usedToday = await countTodayAiUsage(userId);
    const limitCheck = checkLimit({ tier, key: 'icebreaker_per_day', used: usedToday });
    if (!limitCheck.ok) {
      logInfo('appreciation.questions.limit', { userId, used: usedToday, limit, tier, blocked: true });
      return res.status(limitCheck.status).json(limitCheck.body);
    }

    // Don't repeat anything already cached OR anything the client shows already.
    const avoidSet = new Set([...cached, ...clientAvoid]);
    const avoid = [...avoidSet].slice(0, 40);
    logInfo('appreciation.questions.input', { userId, scopeId, avoidCount: avoid.length });

    const result = await llmService.generateAppreciationQuestions({ avoid });
    const meta = result._meta;
    delete result._meta;

    const fresh = (result.questions || [])
      .map((q) => (typeof q === 'string' ? q.trim() : ''))
      .filter(Boolean);
    const known = new Set(cached);
    const added = fresh.filter((q) => !known.has(q));
    if (added.length === 0) {
      logWarn('appreciation.questions.empty', { userId, scopeId, freshCount: fresh.length });
      return res.status(502).json({
        success: false,
        message: 'AI 一時想不出新問題，先用現有的問題，等等再試一次。',
        error_code: 'APPRECIATION_QUESTIONS_EMPTY',
      });
    }

    // Append to the shared pool (newest kept if we hit the cap) and persist.
    const merged = [...cached, ...added].slice(-APPRECIATION_POOL_CAP);
    try {
      await db.query(
        `INSERT INTO appreciation_question_cache (scope_id, questions, provider, model, gen_count)
         VALUES ($1, $2::jsonb, $3, $4, 1)
         ON CONFLICT (scope_id) DO UPDATE SET
           questions = EXCLUDED.questions,
           provider = EXCLUDED.provider,
           model = EXCLUDED.model,
           gen_count = appreciation_question_cache.gen_count + 1,
           updated_at = NOW()`,
        [scopeId, JSON.stringify(merged), meta?.provider || null, meta?.model || null]
      );
    } catch (saveErr) {
      logWarn('appreciation.cache.save_failed', { err: saveErr.message });
    }

    logInfo('appreciation.questions.cost', {
      userId,
      scopeId,
      provider: meta?.provider,
      model: meta?.model,
      costUsd: meta?.costUsd,
      durationMs: meta?.durationMs,
      added: added.length,
      poolSize: merged.length,
      usedToday: usedToday + 1,
      limit,
      tier,
    });

    await recordAiUsage(userId, 'appreciation_questions', JSON.stringify({ avoidCount: avoid.length }), meta);

    res.json({ success: true, questions: merged, added, cached: false });
  } catch (error) {
    logError('Generate appreciation questions failed', { err: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      message: 'AI 暫時無法產生新問題，先用現有的問題，稍後再試一次。',
      error_code: 'APPRECIATION_QUESTIONS_FAILED',
    });
  }
});

module.exports = router;
