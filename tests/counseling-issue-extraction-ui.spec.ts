import { test, expect } from '@playwright/test';
import type { CounselingIssue, RecurringPattern } from '../src/services/api';

// End-to-end UI test for:
// 1. Level 1 Automatic Issue Extraction prompt on a completed conversation
//    (review, edit, confirm to Counseling Summary, merge duplicate, dismiss).
// 2. Level 1 + Level 2 Counseling Summary integration inside TherapySummaryCard
//    (confirmed unresolved issues, recurring themes confirm/edit/dismiss,
//     and clickable links jumping straight back to the original conversation).

const FAKE_USER = {
  id: '11111111-1111-1111-1111-111111111111',
  email: 'a@x.test',
  nickname: '小美',
  selected_therapist: 'luma',
};
const PARTNER_ID = '88888888-8888-8888-8888-888888888888';
const COUPLE_ID = '33333333-3333-3333-3333-333333333333';
const EVENT_PLAYGROUND_ID = '22222222-2222-2222-2222-222222222222';
const EVENT_WEEKEND_ID = '22222222-2222-2222-2222-222222222223';
const ISSUE_1_ID = '44444444-4444-4444-4444-444444444401';
const ISSUE_2_ID = '44444444-4444-4444-4444-444444444402';
const ISSUE_DUP_ID = '44444444-4444-4444-4444-444444444403';
const EXISTING_ISSUE_ID = '44444444-4444-4444-4444-444444444499';
const PATTERN_1_ID = '55555555-5555-5555-5555-555555555501';

const PLAYGROUND_EVENT = {
  id: EVENT_PLAYGROUND_ID,
  couple_id: COUPLE_ID,
  created_by: FAKE_USER.id,
  title: '公園帶孩子回家的分歧',
  summary: '在公園要離開時雙方對步調與決策方式意見不同。',
  emotions: ['委屈'],
  tags: ['育兒', '溝通'],
  toxicity_flags: [],
  versions: { neutral: '', firm: '', warm: '' },
  selected_version: null,
  is_private: false,
  status: 'resolved',
  translation_enabled: false,
  therapy_note: null,
  resolve_requested_by: null,
  resolve_requested_at: null,
  resolved_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  messages: [
    {
      id: 'aaaaaaaa-0000-0000-0000-000000000001',
      event_id: EVENT_PLAYGROUND_ID,
      sender_id: FAKE_USER.id,
      content: '你沒有先跟我討論就直接決定帶孩子離開公園，我覺得沒被聽見。',
      is_ai: false,
      created_at: new Date().toISOString(),
      read_at: null,
      edited_at: null,
    },
    {
      id: 'aaaaaaaa-0000-0000-0000-000000000002',
      event_id: EVENT_PLAYGROUND_ID,
      sender_id: PARTNER_ID,
      content: '當時孩子已經很累了，我只是想快點回家。',
      is_ai: false,
      created_at: new Date().toISOString(),
      read_at: null,
      edited_at: null,
    },
  ],
};

test.describe('Counseling Issue Extraction & Recurring Themes UI', () => {
  test('review, edit, confirm, merge duplicate, dismiss on resolved event and navigate from Counseling Summary', async ({ page }) => {
    const now = new Date().toISOString();

    // Stateful in-memory fixtures so every click round-trips cleanly.
    const issuesState: Record<string, CounselingIssue> = {
      [EXISTING_ISSUE_ID]: {
        id: EXISTING_ISSUE_ID,
        coupleId: COUPLE_ID,
        sourceEventId: EVENT_WEEKEND_ID,
        sourceEventTitle: '週末行程安排分歧',
        sourceEventCreatedAt: now,
        title: '事前溝通與共同決定',
        description: '在做家庭安排前，如何先交換彼此想法。',
        context: '週末行程未先討論即定案。',
        underlyingNeeds: ['可能希望想法先被聽見'],
        participantAttributions: [],
        status: 'confirmed',
        duplicateOfIssueId: null,
        duplicateOf: null,
        supportingEventIds: [],
        supportingConversations: [],
        confirmedBy: FAKE_USER.id,
        addedToSummaryAt: now,
        dismissedBy: null,
        dismissedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      [ISSUE_1_ID]: {
        id: ISSUE_1_ID,
        coupleId: COUPLE_ID,
        sourceEventId: EVENT_PLAYGROUND_ID,
        sourceEventTitle: PLAYGROUND_EVENT.title,
        sourceEventCreatedAt: now,
        title: '育兒現場的溝通與決策方式',
        description: '雙方對於在孩子面前如何快速溝通並做決定，可能存在不同期待。',
        context: '在公園準備離開時，雙方對處理步調出現落差。',
        underlyingNeeds: ['可能希望被聽見', '或許期待共同參與決定'],
        participantAttributions: [],
        status: 'suggested',
        duplicateOfIssueId: null,
        duplicateOf: null,
        supportingEventIds: [],
        supportingConversations: [],
        confirmedBy: null,
        addedToSummaryAt: null,
        dismissedBy: null,
        dismissedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      [ISSUE_2_ID]: {
        id: ISSUE_2_ID,
        coupleId: COUPLE_ID,
        sourceEventId: EVENT_PLAYGROUND_ID,
        sourceEventTitle: PLAYGROUND_EVENT.title,
        sourceEventCreatedAt: now,
        title: '設定孩子界線的不同做法',
        description: '雙方對孩子界線的寬嚴程度不同，可能容易在當下產生緊張。',
        context: '兩人對孩子是否該立即離開有不同判斷。',
        underlyingNeeds: ['可能期待教養步調更有默契'],
        participantAttributions: [],
        status: 'suggested',
        duplicateOfIssueId: null,
        duplicateOf: null,
        supportingEventIds: [],
        supportingConversations: [],
        confirmedBy: null,
        addedToSummaryAt: null,
        dismissedBy: null,
        dismissedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      [ISSUE_DUP_ID]: {
        id: ISSUE_DUP_ID,
        coupleId: COUPLE_ID,
        sourceEventId: EVENT_PLAYGROUND_ID,
        sourceEventTitle: PLAYGROUND_EVENT.title,
        sourceEventCreatedAt: now,
        title: '重大安排前的事前商量',
        description: '與既有議題相似，可選擇併入作為補充脈絡。',
        context: '公園事件再次出現事前未商量的情況。',
        underlyingNeeds: ['可能希望先被詢問'],
        participantAttributions: [],
        status: 'suggested',
        duplicateOfIssueId: EXISTING_ISSUE_ID,
        duplicateOf: {
          id: EXISTING_ISSUE_ID,
          title: '事前溝通與共同決定',
          description: '在做家庭安排前，如何先交換彼此想法。',
          sourceEventId: EVENT_WEEKEND_ID,
          sourceEventTitle: '週末行程安排分歧',
        },
        supportingEventIds: [],
        supportingConversations: [],
        confirmedBy: null,
        addedToSummaryAt: null,
        dismissedBy: null,
        dismissedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    };

    const patternsState: Record<string, RecurringPattern> = {
      [PATTERN_1_ID]: {
        id: PATTERN_1_ID,
        coupleId: COUPLE_ID,
        title: '在共同決定中感到被聽見與被納入討論',
        description: '可能反映在育兒、週末安排與家務等不同情境中，都期待在做決定前先交換想法。',
        patternType: 'recurring_need',
        category: 'communication',
        linkedIssueIds: [EXISTING_ISSUE_ID, ISSUE_1_ID],
        linkedEventIds: [EVENT_WEEKEND_ID, EVENT_PLAYGROUND_ID, '22222222-2222-2222-2222-222222222224'],
        linkedIssues: [
          { id: EXISTING_ISSUE_ID, title: '事前溝通與共同決定', sourceEventId: EVENT_WEEKEND_ID, sourceEventTitle: '週末行程安排分歧', status: 'confirmed' },
        ],
        linkedConversations: [
          { eventId: EVENT_PLAYGROUND_ID, title: PLAYGROUND_EVENT.title, createdAt: now },
          { eventId: EVENT_WEEKEND_ID, title: '週末行程安排分歧', createdAt: now },
          { eventId: '22222222-2222-2222-2222-222222222224', title: '家務責任分配討論', createdAt: now },
        ],
        frequency: 3,
        confidence: 'recurring',
        status: 'suggested',
        expressedBy: [{ who: '小美', note: '希望先討論' }],
        firstObservedAt: now,
        lastObservedAt: now,
        confirmedBy: null,
        addedToSummaryAt: null,
        createdAt: now,
        updatedAt: now,
      },
    };

    await page.addInitScript((user) => {
      localStorage.setItem('authToken', 'fake-jwt');
      localStorage.setItem('authUser', JSON.stringify(user));
      localStorage.setItem('authState', JSON.stringify({ user, isAuthenticated: true, partnerConnected: true }));
      localStorage.setItem('pairingPromptDismissed', 'true');
      localStorage.setItem('authTokenExpiresAt', new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString());
    }, FAKE_USER);

    await page.route('**/api/**', async (route) => {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });

    await page.route('**/api/couples**', async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            couple: {
              id: COUPLE_ID,
              user1_id: FAKE_USER.id,
              user1_nickname: FAKE_USER.nickname,
              user2_id: PARTNER_ID,
              user2_nickname: '小明',
            },
          }),
        });
      }
      return route.fallback();
    });

    await page.route('**/api/auth/**', async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, user: FAKE_USER, partnerConnected: true }),
        });
      }
      return route.fallback();
    });

    await page.route('**/api/therapists**', async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, therapists: [], consultations: [], dedicated: null }),
        });
      }
      return route.fallback();
    });

    await page.route('**/api/events/**', async (route) => {
      const url = route.request().url();
      const method = route.request().method();

      if (method === 'GET' && url.endsWith('/api/events/counseling-summary/items')) {
        const allIssues = Object.values(issuesState);
        const allPatterns = Object.values(patternsState).filter((p) => p.status !== 'dismissed');
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            confirmedIssues: allIssues.filter((i) => i.status === 'confirmed'),
            pendingSuggestions: allIssues.filter((i) => i.status === 'suggested'),
            patterns: allPatterns,
            thresholds: { emergingMin: 2, recurringMin: 3 },
          }),
        });
      }

      if (method === 'GET' && url.endsWith(`/api/events/${EVENT_PLAYGROUND_ID}/issues`)) {
        const evIssues = Object.values(issuesState).filter((i) => i.sourceEventId === EVENT_PLAYGROUND_ID);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, extractionStatus: 'completed', issues: evIssues }),
        });
      }

      const issueEditMatch = url.match(/\/api\/events\/counseling-issues\/([^/]+)$/);
      if (method === 'PATCH' && issueEditMatch) {
        const id = issueEditMatch[1];
        const body = route.request().postDataJSON() || {};
        issuesState[id] = { ...issuesState[id], ...body };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, issue: issuesState[id] }),
        });
      }

      const issueConfirmMatch = url.match(/\/api\/events\/counseling-issues\/([^/]+)\/confirm$/);
      if (method === 'POST' && issueConfirmMatch) {
        const id = issueConfirmMatch[1];
        const body = route.request().postDataJSON() || {};
        if (body.mergeIntoIssueId) {
          const target = issuesState[body.mergeIntoIssueId];
          target.supportingEventIds = [...new Set([...target.supportingEventIds, issuesState[id].sourceEventId])];
          target.supportingConversations = [
            ...target.supportingConversations,
            {
              eventId: issuesState[id].sourceEventId,
              eventTitle: issuesState[id].sourceEventTitle,
              context: body.context || issuesState[id].context,
              addedAt: now,
            },
          ];
          issuesState[id].status = 'dismissed';
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, merged: true, issue: target }),
          });
        }
        issuesState[id] = { ...issuesState[id], ...body, status: 'confirmed', addedToSummaryAt: now };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, merged: false, issue: issuesState[id] }),
        });
      }

      const issueDismissMatch = url.match(/\/api\/events\/counseling-issues\/([^/]+)\/dismiss$/);
      if (method === 'POST' && issueDismissMatch) {
        const id = issueDismissMatch[1];
        issuesState[id].status = 'dismissed';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, issue: issuesState[id] }),
        });
      }

      const patConfirmMatch = url.match(/\/api\/events\/recurring-patterns\/([^/]+)\/confirm$/);
      if (method === 'POST' && patConfirmMatch) {
        const id = patConfirmMatch[1];
        patternsState[id] = { ...patternsState[id], status: 'confirmed', confidence: 'strong', addedToSummaryAt: now };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, pattern: patternsState[id] }),
        });
      }

      if (method === 'GET' && url.endsWith(`/api/events/${EVENT_PLAYGROUND_ID}`)) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, event: PLAYGROUND_EVENT }),
        });
      }

      return route.fallback();
    });

    await page.route('**/api/events*', async (route) => {
      const url = route.request().url();
      const method = route.request().method();
      if (method === 'GET' && /\/api\/events(\?[^/]*)?$/.test(url)) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, events: [PLAYGROUND_EVENT], total: 1 }),
        });
      }
      return route.fallback();
    });

    // 1. Open the completed conversation in 對話 → 好好說話
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('nav-tab-talk').click();

    await page.locator('text=公園帶孩子回家的分歧').first().click();

    // Unobtrusive suggested issues prompt appears automatically
    const panel = page.getByTestId('suggested-issues-panel');
    await expect(panel).toBeVisible({ timeout: 10000 });
    await expect(panel).toContainText('可能值得和心理師討論的議題');

    // Expand suggested issues cards
    await page.getByTestId('suggested-issues-review-toggle').click();
    await expect(page.getByTestId('suggested-issue-card')).toHaveCount(3);

    // Edit the first card, save, and confirm (Add to Counseling Summary)
    const firstCard = page.getByTestId('suggested-issue-card').first();
    await firstCard.getByTestId('suggested-issue-edit').click();
    await firstCard.getByTestId('suggested-issue-edit-title').fill('溝通與育兒決策的默契');
    await firstCard.getByTestId('suggested-issue-save-edit').click();
    await expect(firstCard).toContainText('溝通與育兒決策的默契');
    await firstCard.getByTestId('suggested-issue-confirm').click();

    // Confirmed item now appears in the confirmed list on the event
    await expect(page.getByTestId('suggested-issue-confirmed-item')).toContainText('溝通與育兒決策的默契');

    // Dismiss the second card ("設定孩子界線的不同做法")
    const dismissTarget = page.getByTestId('suggested-issue-card').filter({ hasText: '設定孩子界線的不同做法' });
    await dismissTarget.getByTestId('suggested-issue-dismiss').click();

    // Merge the duplicate card as supporting context onto the existing topic
    const dupCard = page.getByTestId('suggested-issue-card').filter({ hasText: '重大安排前的事前商量' });
    await expect(dupCard.getByTestId('suggested-issue-duplicate-notice')).toBeVisible();
    await dupCard.getByTestId('suggested-issue-merge-duplicate').click();

    // No pending suggested cards remain
    await expect(page.getByTestId('suggested-issue-card')).toHaveCount(0);

    // 2. Navigate to 專業諮商師 (Counseling Summary) via TalkSwitcher
    await page.getByTestId('talk-switcher-toggle').click();
    await page.getByTestId('talk-therapists-entry').click();

    // Counseling Summary displays BOTH Level 1 confirmed issues AND Level 2 recurring themes
    const summarySection = page.getByTestId('counseling-issues-section');
    await expect(summarySection).toBeVisible({ timeout: 10000 });

    const level1 = page.getByTestId('counseling-level1-issues');
    await expect(level1).toContainText('溝通與育兒決策的默契');
    await expect(level1).toContainText('事前溝通與共同決定');
    // Merged supporting context is visible on the existing issue!
    await expect(level1).toContainText('公園事件再次出現事前未商量的情況');

    const level2 = page.getByTestId('counseling-level2-patterns');
    await expect(level2).toContainText('在共同決定中感到被聽見與被納入討論');
    await expect(level2).toContainText('跨 3 段對話');

    // Confirm the suggested recurring theme → upgrades badge to "已確認的反覆模式"
    await level2.getByTestId('pattern-confirm').click();
    const confirmedPattern = page.getByTestId('recurring-pattern-confirmed-card');
    await expect(confirmedPattern).toBeVisible();
    await expect(confirmedPattern).toContainText('已確認的反覆模式');

    // 3. Click the source conversation link to jump directly back to the original EventDetail!
    await level1.getByTestId(`open-source-event-${EVENT_PLAYGROUND_ID}`).first().click();
    await expect(page.locator('text=你沒有先跟我討論就直接決定帶孩子離開公園')).toBeVisible({ timeout: 10000 });
  });
});
