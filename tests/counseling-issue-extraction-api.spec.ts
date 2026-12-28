import { test, expect, request, APIRequestContext } from '@playwright/test';
import path from 'path';
import dotenv from 'dotenv';

// Real HTTP + PostgreSQL end-to-end API spec for:
// - Automatic Level 1 issue extraction triggered on conversation completion
//   (closure finalize) without invoking AI Counselor
// - Review, edit, confirm, duplicate merge, and dismiss (never re-prompted)
// - Edge cases: active conversation, short conversation, already-resolved conversation
// - Level 2 Incremental Recurring Needs Analysis across 3 distinct conversations
//   (1st → none, 2nd → emerging, 3rd → recurring, confirmed → strong; dismiss
//    preserves supporting issues and original conversations).

dotenv.config({ path: path.resolve(__dirname, '.env.test'), override: true });

const BACKEND_BASE = process.env.PLAYWRIGHT_BACKEND_BASE || 'http://localhost:8080';
const API = `${BACKEND_BASE}/api`;

const STAMP = Date.now();
const A = { email: `issues-a-${STAMP}@twogether.app`, nickname: '小美', password: 'test123456' };
const B = { email: `issues-b-${STAMP}@twogether.app`, nickname: '小明', password: 'test123456' };

async function registerOrLogin(user: typeof A): Promise<string> {
  const base = await request.newContext();
  try {
    const reg = await base.post(`${API}/auth/register`, { data: user });
    if (reg.ok()) return (await reg.json()).token;
    const login = await base.post(`${API}/auth/login`, {
      data: { email: user.email, password: user.password },
    });
    if (!login.ok()) throw new Error(`login failed: ${login.status()} ${await login.text()}`);
    return (await login.json()).token;
  } finally {
    await base.dispose();
  }
}

function ctxFor(token: string) {
  return request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
}

async function pair(ctxA: APIRequestContext, ctxB: APIRequestContext) {
  const codeRes = await ctxA.post(`${API}/couples/pairing-code`, { data: {} });
  const code = (await codeRes.json())?.code;
  if (!code) throw new Error(`no pairing code: ${codeRes.status()} ${await codeRes.text()}`);
  const join = await ctxB.post(`${API}/couples`, { data: { pairing_code: code } });
  if (!join.ok()) throw new Error(`pairing join failed: ${join.status()} ${await join.text()}`);
}

async function createAndCompleteConversation(
  ctxA: APIRequestContext,
  ctxB: APIRequestContext,
  opts: {
    title: string;
    summary: string;
    openingMessage: string;
    partnerReply?: string;
    tags?: string[];
    emotions?: string[];
    complete?: boolean;
  }
): Promise<string> {
  const createRes = await ctxA.post(`${API}/events`, {
    data: {
      title: opts.title,
      summary: opts.summary,
      ai_neutral: opts.openingMessage,
      ai_firm: opts.openingMessage,
      ai_warm: opts.openingMessage,
      selected_version: 'warm',
      emotions: opts.emotions ?? ['委屈'],
      tags: opts.tags ?? ['溝通'],
    },
  });
  if (!createRes.ok()) throw new Error(`create event failed: ${createRes.status()} ${await createRes.text()}`);
  const eventId = (await createRes.json()).event.id as string;

  if (opts.partnerReply) {
    const replyRes = await ctxB.post(`${API}/events/${eventId}/messages`, {
      data: { content: opts.partnerReply },
    });
    if (!replyRes.ok()) throw new Error(`reply failed: ${replyRes.status()} ${await replyRes.text()}`);
  }

  if (opts.complete !== false) {
    const startRes = await ctxA.post(`${API}/events/${eventId}/closure/start`, { data: {} });
    if (!startRes.ok()) throw new Error(`closure start failed: ${startRes.status()} ${await startRes.text()}`);
    const subA = await ctxA.post(`${API}/events/${eventId}/closure/submit`, {
      data: { commitment: '下次我會先說出我的擔心。' },
    });
    if (!subA.ok()) throw new Error(`submit A failed: ${subA.status()} ${await subA.text()}`);
    const subB = await ctxB.post(`${API}/events/${eventId}/closure/submit`, {
      data: { commitment: '下次我也會多留一點時間溝通。' },
    });
    if (!subB.ok()) throw new Error(`submit B failed: ${subB.status()} ${await subB.text()}`);
  }

  return eventId;
}

let ctxA: APIRequestContext;
let ctxB: APIRequestContext;

test.describe.serial('Counseling Issue Extraction & Recurring Patterns API (Real DB)', () => {
  test.beforeAll(async () => {
    const tokenA = await registerOrLogin(A);
    const tokenB = await registerOrLogin(B);
    ctxA = await ctxFor(tokenA);
    ctxB = await ctxFor(tokenB);
    await pair(ctxA, ctxB);
  });

  test.afterAll(async () => {
    await ctxA?.dispose();
    await ctxB?.dispose();
  });

  test('active (open) conversation does not surface suggested issues', async () => {
    const openEventId = await createAndCompleteConversation(ctxA, ctxB, {
      title: '還在討論中的事',
      summary: '我們還在討論週末怎麼安排，意見還不合。',
      openingMessage: '你都沒有先問我就決定行程了。',
      partnerReply: '我們可以再談談。',
      complete: false,
    });

    const res = await ctxA.get(`${API}/events/${openEventId}/issues`);
    expect(res.ok()).toBe(true);
    const body = await res.json();
    expect(body.extractionStatus).toBe('pending');
    expect(body.issues).toEqual([]);
  });

  test('Edge Case 2 & 5: already-resolved and short conversations yield 0 suggestions', async () => {
    const shortId = await createAndCompleteConversation(ctxA, ctxB, {
      title: '小事',
      summary: '剛才一下而已',
      openingMessage: '好喔',
      complete: true,
    });
    const shortRes = await ctxA.get(`${API}/events/${shortId}/issues`);
    const shortBody = await shortRes.json();
    expect(shortBody.extractionStatus).toBe('completed');
    expect(shortBody.issues).toEqual([]);

    const resolvedId = await createAndCompleteConversation(ctxA, ctxB, {
      title: '晚餐吃什麼',
      summary: '雙方已經完全說開也完全達成共識，心情很好。',
      openingMessage: '剛才討論晚餐吃什麼，我們都解決了。',
      partnerReply: '沒事了謝謝你，已經完全達成共識。',
      complete: true,
    });
    const resolvedRes = await ctxA.get(`${API}/events/${resolvedId}/issues`);
    const resolvedBody = await resolvedRes.json();
    expect(resolvedBody.extractionStatus).toBe('completed');
    expect(resolvedBody.issues).toEqual([]);
  });

  test('completing a conversation automatically extracts issues, supports edit/confirm/dismiss, duplicate merge, and incremental Level 2 recurring patterns across 3 conversations', async () => {
    // --- Conversation 1: Playground disagreement (parenting + communication/decision) ---
    const event1Id = await createAndCompleteConversation(ctxA, ctxB, {
      title: '公園帶孩子回家的分歧',
      summary: '在公園決定何時帶孩子離開時，一方覺得沒被先討論與尊重，對孩子的界線也有不同期待。',
      openingMessage: '你沒有先跟我討論就直接決定帶孩子離開公園，我覺得沒有被尊重。',
      partnerReply: '當時孩子已經很累了，我們對教養界線本來就有不同看法。',
      tags: ['育兒', '溝通'],
      emotions: ['委屈'],
    });

    // Automatic extraction already ran during closure finalize — GET returns extracted issues immediately!
    const issues1Res = await ctxA.get(`${API}/events/${event1Id}/issues`);
    expect(issues1Res.ok()).toBe(true);
    const issues1Body = await issues1Res.json();
    expect(issues1Body.extractionStatus).toBe('completed');
    expect(issues1Body.issues.length).toBeGreaterThanOrEqual(2);
    expect(issues1Body.issues.every((i: { status: string }) => i.status === 'suggested')).toBe(true);

    // Edit the first issue and confirm it into Counseling Summary
    const primaryIssue1 = issues1Body.issues[0];
    const dismissTarget1 = issues1Body.issues[1];

    const editRes = await ctxA.patch(`${API}/events/counseling-issues/${primaryIssue1.id}`, {
      data: { title: '育兒與溝通決策時的期待落差' },
    });
    expect(editRes.ok()).toBe(true);
    expect((await editRes.json()).issue.title).toBe('育兒與溝通決策時的期待落差');

    const confirm1Res = await ctxA.post(`${API}/events/counseling-issues/${primaryIssue1.id}/confirm`, { data: {} });
    expect(confirm1Res.ok()).toBe(true);
    const confirm1Body = await confirm1Res.json();
    expect(confirm1Body.merged).toBe(false);
    expect(confirm1Body.issue.status).toBe('confirmed');
    expect(confirm1Body.issue.sourceEventId).toBe(event1Id);
    expect(confirm1Body.issue.addedToSummaryAt).toBeTruthy();

    // Dismiss the second suggestion and verify re-extraction does NOT re-prompt it (Edge Case 7)
    const dismissRes = await ctxA.post(`${API}/events/counseling-issues/${dismissTarget1.id}/dismiss`);
    expect(dismissRes.ok()).toBe(true);
    expect((await dismissRes.json()).issue.status).toBe('dismissed');

    const retryRes = await ctxA.post(`${API}/events/${event1Id}/issues/extract`);
    expect(retryRes.ok()).toBe(true);
    const retryBody = await retryRes.json();
    const reSuggestedDismissed = retryBody.issues.filter(
      (i: { title: string; status: string }) => i.title === dismissTarget1.title && i.status === 'suggested'
    );
    expect(reSuggestedDismissed).toEqual([]);

    // After only 1 confirmed conversation: NO recurring patterns should exist (AC 10.8)
    const summaryAfter1 = await (await ctxA.get(`${API}/events/counseling-summary/items`)).json();
    expect(summaryAfter1.confirmedIssues.length).toBe(1);
    expect(summaryAfter1.patterns).toEqual([]);

    // --- Conversation 2: Weekend family planning (same underlying need: being heard in decisions) ---
    const event2Id = await createAndCompleteConversation(ctxA, ctxB, {
      title: '週末家庭活動安排分歧',
      summary: '週末家庭行程沒有先討論就直接決定，一方感覺自己的想法被忽略。',
      openingMessage: '你排週末活動的時候沒有先跟我討論，我覺得我的意見被忽略了。',
      partnerReply: '我以為這樣安排比較順，沒有想到你會覺得不被尊重。',
      tags: ['溝通'],
      emotions: ['失落'],
    });

    const issues2Body = await (await ctxA.get(`${API}/events/${event2Id}/issues`)).json();
    expect(issues2Body.issues.length).toBeGreaterThanOrEqual(1);
    const issue2 = issues2Body.issues[0];
    // Duplicate detection flags overlap with primaryIssue1!
    expect(issue2.duplicateOfIssueId).toBe(primaryIssue1.id);

    // Confirm as a separate topic to build cross-conversation Level 2 evidence
    const confirm2Res = await ctxA.post(`${API}/events/counseling-issues/${issue2.id}/confirm`, {
      data: { title: '週末行程決策未先商量' },
    });
    expect(confirm2Res.ok()).toBe(true);

    // After 2 distinct conversations: an EMERGING pattern is created (frequency = 2)
    const summaryAfter2 = await (await ctxA.get(`${API}/events/counseling-summary/items`)).json();
    expect(summaryAfter2.patterns.length).toBeGreaterThanOrEqual(1);
    const emergingPattern = summaryAfter2.patterns[0];
    expect(emergingPattern.frequency).toBe(2);
    expect(emergingPattern.confidence).toBe('emerging');
    expect(emergingPattern.status).toBe('suggested');
    expect(emergingPattern.linkedEventIds).toEqual(expect.arrayContaining([event1Id, event2Id]));

    // --- Conversation 3: Household responsibilities (3rd distinct conversation!) ---
    const event3Id = await createAndCompleteConversation(ctxA, ctxB, {
      title: '家務責任分配未先商量',
      summary: '家務分工沒有先討論就直接被決定，一方覺得缺乏共同參與討論。',
      openingMessage: '家務責任分配都沒有先跟我討論就決定了，我覺得這樣不公平。',
      partnerReply: '最近太忙了，我沒有先問你的想法就安排下去。',
      tags: ['家務', '溝通'],
      emotions: ['委屈'],
    });

    const issues3Body = await (await ctxA.get(`${API}/events/${event3Id}/issues`)).json();
    expect(issues3Body.issues.length).toBeGreaterThanOrEqual(1);

    // Confirm one issue from Conversation 3 (test duplicate-merge on the communication one!)
    const commIssue3 = issues3Body.issues.find((i: { duplicateOfIssueId: string | null }) => i.duplicateOfIssueId) || issues3Body.issues[0];
    const mergeRes = await ctxA.post(`${API}/events/counseling-issues/${commIssue3.id}/confirm`, {
      data: { mergeIntoIssueId: primaryIssue1.id },
    });
    expect(mergeRes.ok()).toBe(true);
    const mergeBody = await mergeRes.json();
    expect(mergeBody.merged).toBe(true);
    expect(mergeBody.issue.id).toBe(primaryIssue1.id);
    expect(mergeBody.issue.supportingEventIds).toContain(event3Id);

    // After 3 distinct conversations: the SAME pattern is incrementally updated to frequency = 3, confidence = 'recurring'!
    const summaryAfter3 = await (await ctxA.get(`${API}/events/counseling-summary/items`)).json();
    const updatedPattern = summaryAfter3.patterns.find((p: { id: string }) => p.id === emergingPattern.id);
    expect(updatedPattern).toBeTruthy();
    expect(updatedPattern.frequency).toBe(3);
    expect(updatedPattern.confidence).toBe('recurring');
    expect(updatedPattern.linkedEventIds).toEqual(expect.arrayContaining([event1Id, event2Id, event3Id]));

    // Confirm the recurring pattern → upgrades confidence to 'strong'!
    const patConfirmRes = await ctxA.post(`${API}/events/recurring-patterns/${updatedPattern.id}/confirm`, {
      data: { description: '在育兒、週末安排與家務分工三個情境中，都希望做決定前能先被聽見。' },
    });
    expect(patConfirmRes.ok()).toBe(true);
    const patConfirmBody = await patConfirmRes.json();
    expect(patConfirmBody.pattern.status).toBe('confirmed');
    expect(patConfirmBody.pattern.confidence).toBe('strong');
    expect(patConfirmBody.pattern.addedToSummaryAt).toBeTruthy();

    // Dismissing a pattern MUST NOT delete its supporting issues or conversations (AC 10.8)
    const patDismissRes = await ctxA.post(`${API}/events/recurring-patterns/${updatedPattern.id}/dismiss`);
    expect(patDismissRes.ok()).toBe(true);
    expect((await patDismissRes.json()).pattern.status).toBe('dismissed');

    const finalSummary = await (await ctxA.get(`${API}/events/counseling-summary/items`)).json();
    expect(finalSummary.confirmedIssues.some((i: { id: string }) => i.id === primaryIssue1.id)).toBe(true);
    const ev1StillThere = await ctxA.get(`${API}/events/${event1Id}`);
    expect(ev1StillThere.ok()).toBe(true);
  });

  test('deduplication: re-confirming the same issue or confirming an identical pending suggestion from Counseling Summary never creates duplicates', async () => {
    // Complete TWO conversations with the same underlying topic BEFORE confirming either.
    const evA = await createAndCompleteConversation(ctxA, ctxB, {
      title: '洗碗家務分工爭執 A',
      summary: '洗碗和打掃家務分工沒有共識，一方覺得長期承擔太多責任。',
      openingMessage: '每天都是我在洗碗和打掃家務，分工不公平讓我很累。',
      partnerReply: '我也忙了一整天，不是故意不做家務的。',
      tags: ['家務'],
      emotions: ['委屈'],
    });
    const evB = await createAndCompleteConversation(ctxA, ctxB, {
      title: '打掃家務責任爭執 B',
      summary: '家務整理與責任分工又沒有先講好，彼此累積不滿。',
      openingMessage: '家務整理和洗碗責任每次都落在我身上，覺得很不公平。',
      partnerReply: '好，我承認這次確實沒有分配好家務。',
      tags: ['家務'],
      emotions: ['委屈'],
    });

    // Concurrent re-extract calls must NOT produce duplicate suggested rows on evA
    await Promise.all([
      ctxA.post(`${API}/events/${evA}/issues/extract`),
      ctxA.post(`${API}/events/${evA}/issues/extract`),
    ]);

    const issuesA = (await (await ctxA.get(`${API}/events/${evA}/issues`)).json()).issues;
    const issuesB = (await (await ctxA.get(`${API}/events/${evB}/issues`)).json()).issues;
    const householdA = issuesA.find((i: { title: string }) => i.title.includes('家務'));
    const householdB = issuesB.find((i: { title: string }) => i.title.includes('家務'));
    expect(householdA).toBeTruthy();
    expect(householdB).toBeTruthy();
    expect(householdA.title).toBe(householdB.title);
    // Ensure only 1 suggested row with that title on evA
    expect(issuesA.filter((i: { title: string }) => i.title === householdA.title).length).toBe(1);

    // 1. User confirms householdA from inside the conversation (EventDetail)
    const confirmARes = await ctxA.post(`${API}/events/counseling-issues/${householdA.id}/confirm`, { data: {} });
    expect(confirmARes.ok()).toBe(true);
    const confirmABody = await confirmARes.json();
    expect(confirmABody.merged).toBe(false);
    expect(confirmABody.alreadyConfirmed).toBe(false);

    // 2. Re-confirming the exact same issue ID is idempotent (no duplicate created)
    const reconfirmRes = await ctxA.post(`${API}/events/counseling-issues/${householdA.id}/confirm`, { data: {} });
    expect(reconfirmRes.ok()).toBe(true);
    const reconfirmBody = await reconfirmRes.json();
    expect(reconfirmBody.alreadyConfirmed).toBe(true);

    // 3. In Counseling Summary, householdB is now dynamically flagged as an exact duplicate of householdA
    const summaryBeforeB = await (await ctxA.get(`${API}/events/counseling-summary/items`)).json();
    const pendingB = summaryBeforeB.pendingSuggestions.find((i: { id: string }) => i.id === householdB.id);
    expect(pendingB).toBeTruthy();
    expect(pendingB.duplicateOf?.id).toBe(householdA.id);
    expect(pendingB.duplicateOf?.isExactDuplicate).toBe(true);

    // 4. Even if confirm is called on householdB WITHOUT mergeIntoIssueId, the server
    //    auto-merges it into householdA as supporting context instead of creating a duplicate!
    const confirmBRes = await ctxA.post(`${API}/events/counseling-issues/${householdB.id}/confirm`, { data: {} });
    expect(confirmBRes.ok()).toBe(true);
    const confirmBBody = await confirmBRes.json();
    expect(confirmBBody.merged).toBe(true);
    expect(confirmBBody.issue.id).toBe(householdA.id);
    expect(confirmBBody.issue.supportingEventIds).toContain(evB);

    // Verify Counseling Summary has ONLY ONE confirmed issue with that title,
    // and householdB is cleared from pendingSuggestions!
    const summaryAfterB = await (await ctxA.get(`${API}/events/counseling-summary/items`)).json();
    const matchingConfirmed = summaryAfterB.confirmedIssues.filter((i: { title: string }) => i.title === householdA.title);
    expect(matchingConfirmed.length).toBe(1);
    expect(matchingConfirmed[0].supportingEventIds).toContain(evB);
    expect(summaryAfterB.pendingSuggestions.some((i: { id: string }) => i.id === householdB.id)).toBe(false);
  });
});
