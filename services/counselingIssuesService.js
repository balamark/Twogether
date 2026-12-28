// Counseling Issues & Cross-Conversation Recurring Needs Service.
//
// Bridges everyday completed conversations (events) into the couple's
// Counseling Summary (諮商摘要) in two levels:
//   Level 1: Unresolved Issues extracted from completed conversations, reviewed
//            and explicitly confirmed by the user, preserving source event links.
//   Level 2: Recurring Needs & Patterns incrementally updated across confirmed
//            issues from distinct conversations (never re-reading full history).

const crypto = require('crypto');
const db = require('../database/db');
const llmService = require('./llmService');
const { recordAiUsage } = require('../lib/aiUsage');
const { logInfo, logWarn } = require('../lib/logger');

// Configurable pattern confidence thresholds (PRD §10.5).
// Single incidents (< emergingMin) are NEVER promoted to recurring patterns.
function getPatternThresholds() {
  const emergingMin = Math.max(2, parseInt(process.env.RECURRING_EMERGING_MIN || '2', 10) || 2);
  const recurringMin = Math.max(emergingMin, parseInt(process.env.RECURRING_MIN_CONVERSATIONS || '3', 10) || 3);
  return { emergingMin, recurringMin };
}

function computeConfidence(distinctEventCount, status) {
  const { recurringMin } = getPatternThresholds();
  if (distinctEventCount >= recurringMin && status === 'confirmed') return 'strong';
  if (distinctEventCount >= recurringMin) return 'recurring';
  return 'emerging';
}

function normalizeTextForHash(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function sha256(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function issueDismissFingerprint(sourceEventId, title) {
  return sha256(['issue_dismiss_v1', sourceEventId || 'none', normalizeTextForHash(title)]);
}

function patternDismissFingerprint(title) {
  return sha256(['pattern_dismiss_v1', normalizeTextForHash(title)]);
}

function cleanStringArray(arr, maxItems = 4, maxLen = 80) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((x) => String(x || '').trim().slice(0, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function uniqueUuids(list) {
  const seen = new Set();
  const out = [];
  for (const id of Array.isArray(list) ? list : []) {
    if (typeof id === 'string' && id.trim() && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function mergeExpressedBy(existing, incoming) {
  const base = Array.isArray(existing) ? existing : [];
  const add = Array.isArray(incoming) ? incoming : [];
  const byWho = new Map();
  for (const item of [...base, ...add]) {
    if (!item || !item.who) continue;
    const who = String(item.who).trim().slice(0, 40);
    if (!who) continue;
    if (!byWho.has(who) || item.note) {
      byWho.set(who, {
        who,
        ...(item.userId ? { userId: item.userId } : {}),
        ...(item.note ? { note: String(item.note).trim().slice(0, 160) } : {}),
      });
    }
  }
  return [...byWho.values()].slice(0, 4);
}

function serializeIssue(row, { duplicateMap = {}, eventMap = {} } = {}) {
  const liveEvent = row.source_event_id ? eventMap[row.source_event_id] : null;
  const dupTarget = row.duplicate_of_issue_id ? duplicateMap[row.duplicate_of_issue_id] : null;
  const supportingIds = uniqueUuids(row.supporting_event_ids);
  const rawContexts = Array.isArray(row.supporting_contexts) ? row.supporting_contexts : [];
  const supportingConversations = supportingIds.map((evId) => {
    const ctx = rawContexts.find((c) => c && c.eventId === evId);
    const ev = eventMap[evId];
    return {
      eventId: evId,
      eventTitle: ev?.title || ctx?.eventTitle || '相關對話',
      context: ctx?.context || '',
      addedAt: ctx?.addedAt || null,
    };
  });

  return {
    id: row.id,
    coupleId: row.couple_id,
    sourceEventId: row.source_event_id || null,
    sourceEventTitle: liveEvent?.title || row.source_event_title || '',
    sourceEventCreatedAt: liveEvent?.created_at || null,
    title: row.title,
    description: row.description || '',
    context: row.context || '',
    underlyingNeeds: Array.isArray(row.underlying_needs) ? row.underlying_needs : [],
    participantAttributions: Array.isArray(row.participant_attributions) ? row.participant_attributions : [],
    status: row.status,
    duplicateOfIssueId: row.duplicate_of_issue_id || null,
    duplicateOf: dupTarget
      ? {
          id: dupTarget.id,
          title: dupTarget.title,
          description: dupTarget.description || '',
          sourceEventId: dupTarget.source_event_id || null,
          sourceEventTitle:
            (dupTarget.source_event_id && eventMap[dupTarget.source_event_id]?.title) ||
            dupTarget.source_event_title ||
            '',
        }
      : null,
    supportingEventIds: supportingIds,
    supportingConversations,
    confirmedBy: row.confirmed_by || null,
    addedToSummaryAt: row.added_to_summary_at || null,
    dismissedBy: row.dismissed_by || null,
    dismissedAt: row.dismissed_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function serializePattern(row, { issueMap = {}, eventMap = {} } = {}) {
  const issueIds = uniqueUuids(row.linked_issue_ids);
  const eventIds = uniqueUuids(row.linked_event_ids);

  const linkedIssues = issueIds
    .map((id) => issueMap[id])
    .filter(Boolean)
    .map((iss) => ({
      id: iss.id,
      title: iss.title,
      sourceEventId: iss.source_event_id || null,
      sourceEventTitle:
        (iss.source_event_id && eventMap[iss.source_event_id]?.title) ||
        iss.source_event_title ||
        '',
      status: iss.status,
    }));

  const linkedConversations = eventIds.map((evId) => {
    const ev = eventMap[evId];
    const fallbackIssue = linkedIssues.find((i) => i.sourceEventId === evId);
    return {
      eventId: evId,
      title: ev?.title || fallbackIssue?.sourceEventTitle || '相關對話',
      createdAt: ev?.created_at || null,
    };
  });

  return {
    id: row.id,
    coupleId: row.couple_id,
    title: row.title,
    description: row.description || '',
    patternType: row.pattern_type,
    category: row.category,
    linkedIssueIds: issueIds,
    linkedEventIds: eventIds,
    linkedIssues,
    linkedConversations,
    frequency: row.frequency,
    confidence: row.confidence,
    status: row.status,
    expressedBy: Array.isArray(row.expressed_by) ? row.expressed_by : [],
    firstObservedAt: row.first_observed_at,
    lastObservedAt: row.last_observed_at,
    confirmedBy: row.confirmed_by || null,
    addedToSummaryAt: row.added_to_summary_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadEventMap(eventIds) {
  const ids = uniqueUuids(eventIds);
  if (!ids.length) return {};
  const res = await db.query(
    `SELECT id, title, created_at, resolved_at FROM events WHERE id = ANY($1::uuid[])`,
    [ids]
  );
  const map = {};
  for (const r of res.rows) map[r.id] = r;
  return map;
}

// ---------------------------------------------------------------------------
// Level 1: Automatic Issue Extraction on Conversation Completion
// ---------------------------------------------------------------------------
// Triggered automatically from afterFinalize / sweepOverdueClosures (and lazily
// on GET /events/:id/issues for legacy resolved events). Never throws to block
// conversation completion.
async function extractIssuesForEvent(eventId, userId, { force = false } = {}) {
  try {
    const evRes = await db.query(`SELECT * FROM events WHERE id = $1`, [eventId]);
    const event = evRes.rows[0];
    if (!event) return { status: 'skipped', issues: [] };
    if (event.is_private || event.status !== 'resolved') {
      return { status: 'skipped', issues: [] };
    }

    const [msgRes, closureRes, commRes, coupleRes] = await Promise.all([
      db.query(
        `SELECT m.id, m.sender_id, m.content, m.is_ai, m.created_at, u.nickname AS sender_name
           FROM event_messages m
           LEFT JOIN users u ON u.id = m.sender_id
          WHERE m.event_id = $1
          ORDER BY m.created_at ASC`,
        [eventId]
      ),
      db.query(`SELECT * FROM event_closures WHERE event_id = $1`, [eventId]),
      db.query(
        `SELECT c.text, c.review_status, u.nickname AS who
           FROM commitments c
           LEFT JOIN users u ON u.id = c.owner_id
          WHERE c.event_id = $1 AND c.status IN ('draft', 'active')
          ORDER BY c.created_at ASC`,
        [eventId]
      ),
      db.query(
        `SELECT u1.nickname AS user1_nickname, u2.nickname AS user2_nickname
           FROM couples c
           LEFT JOIN users u1 ON u1.id = c.user1_id
           LEFT JOIN users u2 ON u2.id = c.user2_id
          WHERE c.id = $1`,
        [event.couple_id]
      ),
    ]);

    const messages = msgRes.rows.map((m) => ({
      id: m.id,
      senderId: m.sender_id,
      senderName: m.sender_name || null,
      content: m.content,
      isAi: m.is_ai === true,
      createdAt: m.created_at,
    }));
    const closure = closureRes.rows[0] || null;
    const commitments = commRes.rows.map((c) => ({
      who: c.who,
      text: c.text,
      reviewStatus: c.review_status,
    }));
    const partners = coupleRes.rows[0]
      ? { user1: coupleRes.rows[0].user1_nickname, user2: coupleRes.rows[0].user2_nickname }
      : null;

    const extractionHash = sha256([
      'issue_extract_v1',
      event.id,
      event.title,
      event.summary,
      messages.map((m) => [m.id, m.content]),
      closure?.shared_decision || '',
      closure?.shared_decision_status || '',
      commitments.map((c) => c.text),
    ]);

    if (!force && event.issue_extraction_status === 'completed' && event.issue_extraction_hash === extractionHash) {
      const existing = await listIssuesForEvent(eventId, event.couple_id);
      return { status: 'completed', issues: existing.issues, cached: true };
    }

    // Edge Case 5: short conversation with insufficient context → do not generate speculative issues.
    const humanMessages = messages.filter((m) => !m.isAi);
    const totalHumanChars = humanMessages.reduce((sum, m) => sum + String(m.content || '').trim().length, 0);
    if (humanMessages.length < 2 && totalHumanChars < 30 && String(event.summary || '').trim().length < 20) {
      await db.query(
        `UPDATE events
            SET issue_extraction_status = 'completed',
                issue_extraction_hash = $2,
                issue_extracted_at = NOW()
          WHERE id = $1`,
        [eventId, extractionHash]
      );
      logInfo('counseling_issues.extract.short_skipped', { eventId, coupleId: event.couple_id });
      const existing = await listIssuesForEvent(eventId, event.couple_id);
      return { status: 'completed', issues: existing.issues };
    }

    // Edge Case 6: detect one-sided conversations (only 1 distinct human sender).
    const distinctSenders = new Set(humanMessages.map((m) => m.senderId).filter(Boolean));
    const oneSided = distinctSenders.size <= 1;

    // Fetch existing confirmed Counseling Summary issues (for duplicate detection)
    // and existing/dismissed rows on this event (so dismissed issues are NEVER re-prompted).
    const [confirmedRes, eventIssuesRes, dismissedRes] = await Promise.all([
      db.query(
        `SELECT id, title, description, source_event_id, source_event_title
           FROM counseling_issues
          WHERE couple_id = $1 AND status = 'confirmed'
          ORDER BY added_to_summary_at DESC NULLS LAST, created_at DESC
          LIMIT 30`,
        [event.couple_id]
      ),
      db.query(
        `SELECT id, title, status, dismissed_fingerprint
           FROM counseling_issues
          WHERE source_event_id = $1 AND couple_id = $2`,
        [eventId, event.couple_id]
      ),
      db.query(
        `SELECT dismissed_fingerprint
           FROM counseling_issues
          WHERE couple_id = $1 AND status = 'dismissed' AND dismissed_fingerprint IS NOT NULL`,
        [event.couple_id]
      ),
    ]);

    const confirmedIssues = confirmedRes.rows;
    const dismissedFingerprints = new Set(dismissedRes.rows.map((r) => r.dismissed_fingerprint));
    const existingEventTitles = new Set(
      eventIssuesRes.rows.map((r) => normalizeTextForHash(r.title))
    );

    const out = await llmService.extractConversationIssues({
      event,
      messages,
      closure,
      commitments,
      existingIssues: confirmedIssues,
      partners,
      oneSided,
    });
    const meta = out._meta;
    const suggestions = Array.isArray(out.suggested_issues) ? out.suggested_issues : [];

    if (userId) {
      await recordAiUsage(userId, 'issue_extraction', `event:${eventId} (${suggestions.length})`, meta);
    }

    const validConfirmedIds = new Set(confirmedIssues.map((c) => c.id));
    let insertedCount = 0;

    for (const item of suggestions) {
      const title = String(item.title || '').trim().slice(0, 160);
      if (!title) continue;
      const normTitle = normalizeTextForHash(title);
      const fp = issueDismissFingerprint(eventId, title);

      // Edge Case 7: never re-prompt a dismissed issue or duplicate an existing row for this event.
      if (dismissedFingerprints.has(fp) || existingEventTitles.has(normTitle)) {
        continue;
      }

      const dupId =
        item.possible_duplicate_of_id && validConfirmedIds.has(item.possible_duplicate_of_id)
          ? item.possible_duplicate_of_id
          : null;

      await db.query(
        `INSERT INTO counseling_issues (
           couple_id, source_event_id, source_event_title,
           title, description, context, underlying_needs, participant_attributions,
           status, duplicate_of_issue_id, extraction_fingerprint
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'suggested',$9,$10)`,
        [
          event.couple_id,
          eventId,
          String(event.title || '').slice(0, 160),
          title,
          String(item.description || '').trim().slice(0, 1000),
          String(item.context || '').trim().slice(0, 1000),
          JSON.stringify(cleanStringArray(item.underlying_needs, 4, 80)),
          JSON.stringify(Array.isArray(item.participant_attributions) ? item.participant_attributions.slice(0, 2) : []),
          dupId,
          extractionHash,
        ]
      );
      existingEventTitles.add(normTitle);
      insertedCount += 1;
    }

    await db.query(
      `UPDATE events
          SET issue_extraction_status = 'completed',
              issue_extraction_hash = $2,
              issue_extracted_at = NOW()
        WHERE id = $1`,
      [eventId, extractionHash]
    );

    logInfo('counseling_issues.extract.done', {
      eventId,
      coupleId: event.couple_id,
      extracted: suggestions.length,
      inserted: insertedCount,
      oneSided,
      provider: meta?.provider,
      durationMs: meta?.durationMs,
    });

    const list = await listIssuesForEvent(eventId, event.couple_id);
    return { status: 'completed', issues: list.issues };
  } catch (err) {
    logWarn('counseling_issues.extract.failed', { eventId, err: err.message });
    try {
      await db.query(
        `UPDATE events SET issue_extraction_status = 'failed' WHERE id = $1 AND issue_extraction_status IS NULL`,
        [eventId]
      );
    } catch {
      /* ignore secondary failure */
    }
    return { status: 'failed', issues: [] };
  }
}

async function listIssuesForEvent(eventId, coupleId) {
  const [evRes, rowsRes] = await Promise.all([
    db.query(`SELECT id, title, created_at, issue_extraction_status, issue_extracted_at FROM events WHERE id = $1`, [eventId]),
    db.query(
      `SELECT * FROM counseling_issues
        WHERE source_event_id = $1 AND couple_id = $2
        ORDER BY created_at ASC`,
      [eventId, coupleId]
    ),
  ]);
  const ev = evRes.rows[0] || null;
  const rows = rowsRes.rows;

  const dupIds = uniqueUuids(rows.map((r) => r.duplicate_of_issue_id));
  const dupMap = {};
  if (dupIds.length) {
    const dRes = await db.query(
      `SELECT id, title, description, source_event_id, source_event_title
         FROM counseling_issues
        WHERE id = ANY($1::uuid[]) AND couple_id = $2 AND status = 'confirmed'`,
      [dupIds, coupleId]
    );
    for (const d of dRes.rows) dupMap[d.id] = d;
  }

  const allEventIds = [
    eventId,
    ...rows.flatMap((r) => r.supporting_event_ids || []),
    ...Object.values(dupMap).map((d) => d.source_event_id),
  ];
  const eventMap = await loadEventMap(allEventIds);

  return {
    extractionStatus: ev?.issue_extraction_status || null,
    extractedAt: ev?.issue_extracted_at || null,
    issues: rows.map((r) => serializeIssue(r, { duplicateMap: dupMap, eventMap })),
  };
}

// ---------------------------------------------------------------------------
// Level 2: Incremental Cross-Conversation Recurring Needs Analysis
// ---------------------------------------------------------------------------
// Called incrementally whenever an issue is confirmed or receives a new
// supporting conversation. Never re-reads raw conversation transcripts — only
// compares the newly confirmed issue against existing patterns and compact
// confirmed issues from distinct conversations.
async function runIncrementalPatternAnalysis(coupleId, triggerIssueRow, actingUserId) {
  try {
    const [confirmedRes, patternsRes] = await Promise.all([
      db.query(
        `SELECT * FROM counseling_issues
          WHERE couple_id = $1 AND status = 'confirmed'
          ORDER BY added_to_summary_at DESC NULLS LAST, created_at DESC
          LIMIT 50`,
        [coupleId]
      ),
      db.query(
        `SELECT * FROM recurring_patterns
          WHERE couple_id = $1
          ORDER BY frequency DESC, last_observed_at DESC`,
        [coupleId]
      ),
    ]);

    const confirmedRows = confirmedRes.rows;
    const allPatterns = patternsRes.rows;
    const activePatterns = allPatterns.filter((p) => p.status !== 'dismissed');
    const dismissedPatterns = allPatterns.filter((p) => p.status === 'dismissed');

    // Collect distinct source conversations across all confirmed issues.
    const distinctEventSet = new Set();
    for (const r of confirmedRows) {
      if (r.source_event_id) distinctEventSet.add(r.source_event_id);
      for (const sid of r.supporting_event_ids || []) distinctEventSet.add(sid);
    }

    // PRD §10.5 & §10.8: Single incidents are NEVER labeled as recurring patterns.
    const { emergingMin } = getPatternThresholds();
    if (distinctEventSet.size < emergingMin && activePatterns.length === 0) {
      return { updated: 0, created: 0 };
    }

    const issueById = new Map(confirmedRows.map((r) => [r.id, r]));
    const triggerRow = issueById.get(triggerIssueRow.id) || triggerIssueRow;

    const toCompactIssue = (r) => ({
      id: r.id,
      sourceEventId: r.source_event_id,
      sourceEventTitle: r.source_event_title,
      supportingEventIds: uniqueUuids(r.supporting_event_ids),
      title: r.title,
      description: r.description,
      context: r.context,
      underlyingNeeds: Array.isArray(r.underlying_needs) ? r.underlying_needs : [],
      participantAttributions: Array.isArray(r.participant_attributions) ? r.participant_attributions : [],
    });

    const out = await llmService.analyzeRecurringPatternsIncremental({
      newIssue: toCompactIssue(triggerRow),
      confirmedIssues: confirmedRows.map(toCompactIssue),
      existingPatterns: activePatterns.map((p) => ({
        id: p.id,
        title: p.title,
        description: p.description,
        patternType: p.pattern_type,
        category: p.category,
        frequency: p.frequency,
        status: p.status,
      })),
      dismissedPatternTitles: dismissedPatterns.map((p) => p.title),
    });

    const meta = out._meta;
    if (actingUserId) {
      await recordAiUsage(actingUserId, 'recurring_pattern', `issue:${triggerRow.id}`, meta);
    }

    const dismissedFpSet = new Set(
      dismissedPatterns.map((p) => p.dismissed_fingerprint || patternDismissFingerprint(p.title))
    );
    const activeFpSet = new Set(activePatterns.map((p) => patternDismissFingerprint(p.title)));

    let updatedCount = 0;
    let createdCount = 0;

    // 1. Apply incremental updates to existing patterns.
    for (const upd of Array.isArray(out.updates) ? out.updates : []) {
      const existing = activePatterns.find((p) => p.id === upd.pattern_id);
      if (!existing) continue;

      const nextIssueIds = uniqueUuids([...(existing.linked_issue_ids || []), triggerRow.id]);
      const triggerEvents = uniqueUuids([triggerRow.source_event_id, ...(triggerRow.supporting_event_ids || [])]);
      const nextEventIds = uniqueUuids([...(existing.linked_event_ids || []), ...triggerEvents]);
      const nextFreq = Math.max(nextEventIds.length, 1);
      const nextConfidence = computeConfidence(nextFreq, existing.status);
      const nextExpressedBy = mergeExpressedBy(existing.expressed_by, upd.expressed_by);
      const nextDesc =
        existing.edited_by || !upd.updated_description
          ? existing.description
          : upd.updated_description;

      await db.query(
        `UPDATE recurring_patterns
            SET linked_issue_ids = $2::uuid[],
                linked_event_ids = $3::uuid[],
                frequency = $4,
                confidence = $5,
                description = $6,
                expressed_by = $7,
                last_observed_at = NOW()
          WHERE id = $1`,
        [
          existing.id,
          nextIssueIds,
          nextEventIds,
          nextFreq,
          nextConfidence,
          nextDesc,
          JSON.stringify(nextExpressedBy),
        ]
      );
      updatedCount += 1;
    }

    // 2. Insert newly discovered cross-conversation patterns (strictly ≥ emergingMin distinct conversations).
    for (const np of Array.isArray(out.new_patterns) ? out.new_patterns : []) {
      const title = String(np.title || '').trim().slice(0, 160);
      if (!title) continue;
      const fp = patternDismissFingerprint(title);
      if (dismissedFpSet.has(fp) || activeFpSet.has(fp)) continue;

      const matchedIssues = uniqueUuids([...(np.matched_issue_ids || []), triggerRow.id])
        .map((id) => issueById.get(id))
        .filter(Boolean);

      const distinctEvents = uniqueUuids(
        matchedIssues.flatMap((iss) => [iss.source_event_id, ...(iss.supporting_event_ids || [])])
      );

      // Guardrail: never create a pattern from a single conversation!
      if (distinctEvents.length < emergingMin) continue;

      const freq = distinctEvents.length;
      const confidence = computeConfidence(freq, 'suggested');
      const patternType =
        confidence === 'emerging' && np.pattern_type === 'recurring_need'
          ? 'emerging_pattern'
          : np.pattern_type || 'recurring_need';

      const expressed = mergeExpressedBy(
        matchedIssues.flatMap((iss) => (Array.isArray(iss.participant_attributions) ? iss.participant_attributions : [])),
        np.expressed_by
      );

      const observedDates = matchedIssues
        .map((iss) => new Date(iss.created_at).getTime())
        .filter((t) => !Number.isNaN(t));
      const firstObserved = observedDates.length ? new Date(Math.min(...observedDates)) : new Date();

      await db.query(
        `INSERT INTO recurring_patterns (
           couple_id, title, description, pattern_type, category,
           linked_issue_ids, linked_event_ids, frequency, confidence, status,
           expressed_by, first_observed_at, last_observed_at
         ) VALUES ($1,$2,$3,$4,$5,$6::uuid[],$7::uuid[],$8,$9,'suggested',$10,$11,NOW())`,
        [
          coupleId,
          title,
          String(np.description || '').trim().slice(0, 1000),
          patternType,
          np.category || 'communication',
          matchedIssues.map((m) => m.id),
          distinctEvents,
          freq,
          confidence,
          JSON.stringify(expressed),
          firstObserved.toISOString(),
        ]
      );
      activeFpSet.add(fp);
      createdCount += 1;
    }

    logInfo('recurring_patterns.incremental.done', {
      coupleId,
      triggerIssueId: triggerRow.id,
      updated: updatedCount,
      created: createdCount,
    });
    return { updated: updatedCount, created: createdCount };
  } catch (err) {
    logWarn('recurring_patterns.incremental.failed', { coupleId, err: err.message });
    return { updated: 0, created: 0 };
  }
}

// ---------------------------------------------------------------------------
// Issue Actions: Edit, Confirm (Add to Summary or Merge Duplicate), Dismiss
// ---------------------------------------------------------------------------
async function editIssue(issueId, coupleId, userId, { title, description, context, underlyingNeeds }) {
  const existingRes = await db.query(
    `SELECT * FROM counseling_issues WHERE id = $1 AND couple_id = $2`,
    [issueId, coupleId]
  );
  const existing = existingRes.rows[0];
  if (!existing) return null;

  const nextTitle = title !== undefined ? String(title).trim().slice(0, 160) : existing.title;
  const nextDesc = description !== undefined ? String(description).trim().slice(0, 1000) : existing.description;
  const nextContext = context !== undefined ? String(context).trim().slice(0, 1000) : existing.context;
  const nextNeeds = underlyingNeeds !== undefined
    ? cleanStringArray(underlyingNeeds, 4, 80)
    : existing.underlying_needs;

  if (!nextTitle) {
    const err = new Error('議題標題不能為空');
    err.statusCode = 400;
    throw err;
  }

  const updated = (await db.query(
    `UPDATE counseling_issues
        SET title = $3,
            description = $4,
            context = $5,
            underlying_needs = $6,
            edited_by = $7
      WHERE id = $1 AND couple_id = $2
      RETURNING *`,
    [issueId, coupleId, nextTitle, nextDesc, nextContext, JSON.stringify(nextNeeds), userId]
  )).rows[0];

  const eventMap = await loadEventMap([updated.source_event_id, ...(updated.supporting_event_ids || [])]);
  return serializeIssue(updated, { eventMap });
}

async function confirmIssue(
  issueId,
  coupleId,
  userId,
  { title, description, context, underlyingNeeds, mergeIntoIssueId } = {}
) {
  const existingRes = await db.query(
    `SELECT * FROM counseling_issues WHERE id = $1 AND couple_id = $2`,
    [issueId, coupleId]
  );
  const issue = existingRes.rows[0];
  if (!issue) return null;

  // Duplicate handling path: attach this conversation as supporting context to
  // an existing confirmed Counseling Summary topic instead of duplicating it.
  if (mergeIntoIssueId) {
    const targetRes = await db.query(
      `SELECT * FROM counseling_issues
        WHERE id = $1 AND couple_id = $2 AND status = 'confirmed'`,
      [mergeIntoIssueId, coupleId]
    );
    const target = targetRes.rows[0];
    if (!target) {
      const err = new Error('找不到要併入的既有議題');
      err.statusCode = 404;
      throw err;
    }

    const nextSupportingIds = uniqueUuids([
      ...(target.supporting_event_ids || []),
      ...(issue.source_event_id && issue.source_event_id !== target.source_event_id
        ? [issue.source_event_id]
        : []),
    ]);

    const prevContexts = Array.isArray(target.supporting_contexts) ? target.supporting_contexts : [];
    const contextText = context !== undefined ? String(context).trim().slice(0, 1000) : (issue.context || issue.description || '');
    const alreadyHasCtx = issue.source_event_id && prevContexts.some((c) => c && c.eventId === issue.source_event_id);
    const nextContexts = alreadyHasCtx
      ? prevContexts
      : [
          ...prevContexts,
          {
            eventId: issue.source_event_id,
            eventTitle: issue.source_event_title || '',
            context: contextText,
            addedAt: new Date().toISOString(),
          },
        ];

    const updatedTarget = await db.transaction(async (client) => {
      const tRow = (await client.query(
        `UPDATE counseling_issues
            SET supporting_event_ids = $3::uuid[],
                supporting_contexts = $4
          WHERE id = $1 AND couple_id = $2
          RETURNING *`,
        [target.id, coupleId, nextSupportingIds, JSON.stringify(nextContexts)]
      )).rows[0];

      // Mark the source suggestion as dismissed (merged) so it clears cleanly.
      await client.query(
        `UPDATE counseling_issues
            SET status = 'dismissed',
                duplicate_of_issue_id = $3,
                dismissed_by = $4,
                dismissed_at = NOW(),
                dismissed_fingerprint = $5
          WHERE id = $1 AND couple_id = $2`,
        [
          issue.id,
          coupleId,
          target.id,
          userId,
          issueDismissFingerprint(issue.source_event_id, issue.title),
        ]
      );
      return tRow;
    });

    const patternResult = await runIncrementalPatternAnalysis(coupleId, updatedTarget, userId);
    const eventMap = await loadEventMap([updatedTarget.source_event_id, ...(updatedTarget.supporting_event_ids || [])]);
    return {
      merged: true,
      issue: serializeIssue(updatedTarget, { eventMap }),
      patternAnalysis: patternResult,
    };
  }

  // Standard confirm: promote suggestion to confirmed Counseling Summary issue.
  const nextTitle = title !== undefined ? String(title).trim().slice(0, 160) : issue.title;
  const nextDesc = description !== undefined ? String(description).trim().slice(0, 1000) : issue.description;
  const nextContext = context !== undefined ? String(context).trim().slice(0, 1000) : issue.context;
  const nextNeeds = underlyingNeeds !== undefined
    ? cleanStringArray(underlyingNeeds, 4, 80)
    : issue.underlying_needs;

  if (!nextTitle) {
    const err = new Error('議題標題不能為空');
    err.statusCode = 400;
    throw err;
  }

  const confirmed = (await db.query(
    `UPDATE counseling_issues
        SET title = $3,
            description = $4,
            context = $5,
            underlying_needs = $6,
            status = 'confirmed',
            confirmed_by = $7,
            added_to_summary_at = COALESCE(added_to_summary_at, NOW()),
            duplicate_of_issue_id = NULL,
            dismissed_by = NULL,
            dismissed_at = NULL
      WHERE id = $1 AND couple_id = $2
      RETURNING *`,
    [issueId, coupleId, nextTitle, nextDesc, nextContext, JSON.stringify(nextNeeds), userId]
  )).rows[0];

  const patternResult = await runIncrementalPatternAnalysis(coupleId, confirmed, userId);
  const eventMap = await loadEventMap([confirmed.source_event_id, ...(confirmed.supporting_event_ids || [])]);
  return {
    merged: false,
    issue: serializeIssue(confirmed, { eventMap }),
    patternAnalysis: patternResult,
  };
}

async function dismissIssue(issueId, coupleId, userId) {
  const existingRes = await db.query(
    `SELECT * FROM counseling_issues WHERE id = $1 AND couple_id = $2`,
    [issueId, coupleId]
  );
  const issue = existingRes.rows[0];
  if (!issue) return null;

  const fp = issueDismissFingerprint(issue.source_event_id, issue.title);
  const updated = (await db.query(
    `UPDATE counseling_issues
        SET status = 'dismissed',
            dismissed_by = $3,
            dismissed_at = NOW(),
            dismissed_fingerprint = $4
      WHERE id = $1 AND couple_id = $2
      RETURNING *`,
    [issueId, coupleId, userId, fp]
  )).rows[0];

  const eventMap = await loadEventMap([updated.source_event_id, ...(updated.supporting_event_ids || [])]);
  return serializeIssue(updated, { eventMap });
}

// ---------------------------------------------------------------------------
// Pattern Actions: Edit, Confirm, Dismiss
// ---------------------------------------------------------------------------
async function editPattern(patternId, coupleId, userId, { title, description, category }) {
  const existingRes = await db.query(
    `SELECT * FROM recurring_patterns WHERE id = $1 AND couple_id = $2`,
    [patternId, coupleId]
  );
  const existing = existingRes.rows[0];
  if (!existing) return null;

  const nextTitle = title !== undefined ? String(title).trim().slice(0, 160) : existing.title;
  const nextDesc = description !== undefined ? String(description).trim().slice(0, 1000) : existing.description;
  const nextCat = category !== undefined ? String(category).trim().slice(0, 48) : existing.category;

  if (!nextTitle) {
    const err = new Error('主題名稱不能為空');
    err.statusCode = 400;
    throw err;
  }

  const updated = (await db.query(
    `UPDATE recurring_patterns
        SET title = $3,
            description = $4,
            category = $5,
            edited_by = $6
      WHERE id = $1 AND couple_id = $2
      RETURNING *`,
    [patternId, coupleId, nextTitle, nextDesc, nextCat || existing.category, userId]
  )).rows[0];

  return serializeSinglePattern(updated, coupleId);
}

async function confirmPattern(patternId, coupleId, userId, { title, description, category } = {}) {
  const existingRes = await db.query(
    `SELECT * FROM recurring_patterns WHERE id = $1 AND couple_id = $2`,
    [patternId, coupleId]
  );
  const existing = existingRes.rows[0];
  if (!existing) return null;

  const nextTitle = title !== undefined ? String(title).trim().slice(0, 160) : existing.title;
  const nextDesc = description !== undefined ? String(description).trim().slice(0, 1000) : existing.description;
  const nextCat = category !== undefined ? String(category).trim().slice(0, 48) : existing.category;

  if (!nextTitle) {
    const err = new Error('主題名稱不能為空');
    err.statusCode = 400;
    throw err;
  }

  const distinctCount = Math.max(uniqueUuids(existing.linked_event_ids).length, existing.frequency || 1);
  const nextConfidence = computeConfidence(distinctCount, 'confirmed');

  // Record confirming user's nickname in expressed_by where available.
  let userNickname = null;
  if (userId) {
    const uRes = await db.query(`SELECT nickname FROM users WHERE id = $1`, [userId]);
    userNickname = uRes.rows[0]?.nickname || null;
  }
  const nextExpressed = userNickname
    ? mergeExpressedBy(existing.expressed_by, [{ who: userNickname, userId, note: '已確認符合自身經驗' }])
    : existing.expressed_by;

  const updated = (await db.query(
    `UPDATE recurring_patterns
        SET title = $3,
            description = $4,
            category = $5,
            status = 'confirmed',
            confidence = $6,
            expressed_by = $7,
            confirmed_by = $8,
            added_to_summary_at = COALESCE(added_to_summary_at, NOW()),
            dismissed_by = NULL,
            dismissed_at = NULL
      WHERE id = $1 AND couple_id = $2
      RETURNING *`,
    [
      patternId,
      coupleId,
      nextTitle,
      nextDesc,
      nextCat || existing.category,
      nextConfidence,
      JSON.stringify(nextExpressed),
      userId,
    ]
  )).rows[0];

  return serializeSinglePattern(updated, coupleId);
}

// Dismissing a pattern NEVER deletes its supporting issues or original conversations.
async function dismissPattern(patternId, coupleId, userId) {
  const existingRes = await db.query(
    `SELECT * FROM recurring_patterns WHERE id = $1 AND couple_id = $2`,
    [patternId, coupleId]
  );
  const existing = existingRes.rows[0];
  if (!existing) return null;

  const fp = patternDismissFingerprint(existing.title);
  const updated = (await db.query(
    `UPDATE recurring_patterns
        SET status = 'dismissed',
            dismissed_by = $3,
            dismissed_at = NOW(),
            dismissed_fingerprint = $4
      WHERE id = $1 AND couple_id = $2
      RETURNING *`,
    [patternId, coupleId, userId, fp]
  )).rows[0];

  return serializeSinglePattern(updated, coupleId);
}

async function serializeSinglePattern(patternRow, coupleId) {
  const issueIds = uniqueUuids(patternRow.linked_issue_ids);
  const issueMap = {};
  if (issueIds.length) {
    const iRes = await db.query(
      `SELECT id, title, source_event_id, source_event_title, status
         FROM counseling_issues
        WHERE id = ANY($1::uuid[]) AND couple_id = $2`,
      [issueIds, coupleId]
    );
    for (const r of iRes.rows) issueMap[r.id] = r;
  }
  const eventMap = await loadEventMap([
    ...(patternRow.linked_event_ids || []),
    ...Object.values(issueMap).map((i) => i.source_event_id),
  ]);
  return serializePattern(patternRow, { issueMap, eventMap });
}

// ---------------------------------------------------------------------------
// Aggregated Counseling Summary Data (Level 1 + Level 2)
// ---------------------------------------------------------------------------
// Shared by the couple's Counseling Summary UI (TherapySummaryCard) and the
// dedicated human therapist's session view (DedicatedSpace).
async function listCounselingSummaryItems(coupleId, { confirmedOnly = false } = {}) {
  const [issuesRes, patternsRes] = await Promise.all([
    db.query(
      `SELECT * FROM counseling_issues
        WHERE couple_id = $1
          AND status = ANY($2::text[])
        ORDER BY added_to_summary_at DESC NULLS LAST, created_at DESC
        LIMIT 100`,
      [coupleId, confirmedOnly ? ['confirmed'] : ['confirmed', 'suggested']]
    ),
    db.query(
      `SELECT * FROM recurring_patterns
        WHERE couple_id = $1
          AND status = ANY($2::text[])
        ORDER BY (status = 'confirmed') DESC, frequency DESC, last_observed_at DESC
        LIMIT 50`,
      [coupleId, confirmedOnly ? ['confirmed'] : ['confirmed', 'suggested']]
    ),
  ]);

  const issueRows = issuesRes.rows;
  const patternRows = patternsRes.rows;

  const issueMap = {};
  for (const r of issueRows) issueMap[r.id] = r;

  // Also load any linked issues referenced by patterns that weren't in the first query.
  const missingLinkedIssueIds = uniqueUuids(
    patternRows.flatMap((p) => p.linked_issue_ids || [])
  ).filter((id) => !issueMap[id]);
  if (missingLinkedIssueIds.length) {
    const extra = await db.query(
      `SELECT id, title, source_event_id, source_event_title, status
         FROM counseling_issues
        WHERE id = ANY($1::uuid[]) AND couple_id = $2`,
      [missingLinkedIssueIds, coupleId]
    );
    for (const r of extra.rows) issueMap[r.id] = r;
  }

  const allEventIds = [
    ...issueRows.flatMap((r) => [r.source_event_id, ...(r.supporting_event_ids || [])]),
    ...patternRows.flatMap((p) => p.linked_event_ids || []),
    ...Object.values(issueMap).map((i) => i.source_event_id),
  ];
  const eventMap = await loadEventMap(allEventIds);

  const dupMap = {};
  for (const r of issueRows) {
    if (r.status === 'confirmed') dupMap[r.id] = r;
  }

  const confirmedIssues = issueRows
    .filter((r) => r.status === 'confirmed')
    .map((r) => serializeIssue(r, { duplicateMap: dupMap, eventMap }));
  const pendingSuggestions = issueRows
    .filter((r) => r.status === 'suggested')
    .map((r) => serializeIssue(r, { duplicateMap: dupMap, eventMap }));

  const patterns = patternRows.map((p) => serializePattern(p, { issueMap, eventMap }));

  return {
    confirmedIssues,
    pendingSuggestions,
    patterns,
    thresholds: getPatternThresholds(),
  };
}

// Re-run incremental check across the couple's latest confirmed issue (useful
// when the user explicitly clicks refresh or backfills older confirmed issues).
async function refreshRecurringPatterns(coupleId, userId) {
  const latestRes = await db.query(
    `SELECT * FROM counseling_issues
      WHERE couple_id = $1 AND status = 'confirmed'
      ORDER BY added_to_summary_at DESC NULLS LAST, created_at DESC
      LIMIT 1`,
    [coupleId]
  );
  if (!latestRes.rows[0]) {
    return { updated: 0, created: 0 };
  }
  return runIncrementalPatternAnalysis(coupleId, latestRes.rows[0], userId);
}

module.exports = {
  getPatternThresholds,
  computeConfidence,
  extractIssuesForEvent,
  listIssuesForEvent,
  runIncrementalPatternAnalysis,
  refreshRecurringPatterns,
  editIssue,
  confirmIssue,
  dismissIssue,
  editPattern,
  confirmPattern,
  dismissPattern,
  listCounselingSummaryItems,
};
