import { test, expect, type Page } from '@playwright/test';

const DB_KEY = 'tw_guest_db_v1';

async function skipTour(page: Page) {
  await page.addInitScript(() => {
    sessionStorage.setItem('tw_guest_tour_seen', '1');
    localStorage.setItem('tw:intimacyStatsCollapsed', 'false');
    localStorage.setItem('tw:intimacyWarmthCollapsed', 'false');
  });
}

test.describe('親密邀請紀錄 UI redesign, 約會類別 & 關係溫度回顧', () => {
  test('renders compact collapsible stats, single-row segmented control, card hierarchy, search/filter/sort, and relationship warmth', async ({ page }) => {
    await skipTour(page);
    await page.goto('/');

    // Seed additional intimacy invitations in the guest sessionStorage DB so we can
    // exercise pending, accepted, declined, long text truncation, script search, and sorting.
    const seeded = await page.evaluate((dbKey) => {
      const raw = sessionStorage.getItem(dbKey);
      if (!raw) return false;
      const db = JSON.parse(raw);
      const now = Date.now();
      const isoAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
      const isoFuture = (days: number) => new Date(now + days * 86_400_000).toISOString();
      const me = 'guest-me';
      const partner = 'guest-partner';

      db.dirty = true;
      db.intimacy_requests = [
        {
          id: 'gir-accepted',
          requester_id: partner,
          recipient_id: me,
          sender_id: partner,
          receiver_id: me,
          direction: 'received',
          request_type: 'intimate',
          message_content:
            '林總監，今天想不想特別放鬆一下？\n如果是你的話，我不會排斥。\n我已經把房間的燈光調暗，也放了你最喜歡的音樂，希望今晚我們可以慢慢享受只有兩個人的時光，不用趕時間，也不必想工作的事。',
          script_title: '隔壁被選走的小香',
          scheduled_time: isoFuture(1),
          status: 'accepted',
          created_at: isoAgo(2),
          responded_at: isoAgo(1),
          requester_nickname: '阿哲',
          recipient_nickname: '小安',
          sender_nickname: '阿哲',
          receiver_nickname: '小安',
        },
        {
          id: 'gir-pending',
          requester_id: partner,
          recipient_id: me,
          sender_id: partner,
          receiver_id: me,
          direction: 'received',
          request_type: 'romantic',
          message_content: '這週五晚上想跟你單獨約會，一起去散步再回家抱抱',
          script_title: '週末微醺夜',
          scheduled_time: isoFuture(3),
          status: 'pending',
          created_at: isoAgo(1),
          requester_nickname: '阿哲',
          recipient_nickname: '小安',
          sender_nickname: '阿哲',
          receiver_nickname: '小安',
        },
        {
          id: 'gir-declined',
          requester_id: partner,
          recipient_id: me,
          sender_id: partner,
          receiver_id: me,
          direction: 'received',
          request_type: 'intimate',
          message_content: '今晚臨時加班好累，改天再約',
          status: 'rejected',
          created_at: isoAgo(8),
          responded_at: isoAgo(8),
          requester_nickname: '阿哲',
          recipient_nickname: '小安',
          sender_nickname: '阿哲',
          receiver_nickname: '小安',
        },
        {
          id: 'gir-sent-1',
          requester_id: me,
          recipient_id: partner,
          sender_id: me,
          receiver_id: partner,
          direction: 'sent',
          request_type: 'date',
          date_theme: '吃頓好料',
          date_location: '大稻埕餐酒館',
          message_content: '這週辛苦了，想約你去吃頓好料好好放鬆',
          status: 'accepted',
          scheduled_time: isoAgo(1),
          created_at: isoAgo(3),
          responded_at: isoAgo(3),
          requester_nickname: '小安',
          recipient_nickname: '阿哲',
          sender_nickname: '小安',
          receiver_nickname: '阿哲',
        },
      ];
      sessionStorage.setItem(dbKey, JSON.stringify(db));
      return true;
    }, DB_KEY);

    expect(seeded).toBe(true);
    await page.reload();

    // Open 親密邀請紀錄 from 我們 → 紀錄時光 direct entry card
    await page.getByTestId('nav-tab-us').click();
    await page.getByTestId('us-calendar-entry').click();
    const historyEntry = page.getByTestId('calendar-intimacy-history-entry');
    await expect(historyEntry).toBeVisible();
    await historyEntry.click();

    // 1. Compact collapsible stats dashboard
    const statsCard = page.getByTestId('intimacy-stats-card');
    await expect(statsCard).toBeVisible();
    await expect(page.getByTestId('stat-accepted-count')).toHaveText('1');
    await expect(page.getByTestId('stat-pending-count')).toHaveText('1');
    await expect(page.getByTestId('stat-declined-count')).toHaveText('1');
    await expect(page.getByTestId('stat-acceptance-rate')).toContainText('50%');

    // Collapse & expand stats card
    await page.getByTestId('stats-collapse-toggle').click();
    await expect(page.getByTestId('stats-expanded-body')).toHaveCount(0);
    await expect(page.getByTestId('stats-collapsed-summary')).toBeVisible();
    await page.getByTestId('stats-collapse-toggle').click();
    await expect(page.getByTestId('stats-expanded-body')).toBeVisible();

    // 2. Single-row segmented control (all 3 tabs share the exact same top Y)
    const tablist = page.getByTestId('intimacy-segmented-tabs');
    const tabs = tablist.getByRole('tab');
    await expect(tabs).toHaveCount(3);
    const boxes = await Promise.all([
      tabs.nth(0).boundingBox(),
      tabs.nth(1).boundingBox(),
      tabs.nth(2).boundingBox(),
    ]);
    expect(boxes.every(Boolean)).toBe(true);
    expect(Math.abs(boxes[0]!.y - boxes[1]!.y)).toBeLessThan(4);
    expect(Math.abs(boxes[1]!.y - boxes[2]!.y)).toBeLessThan(4);

    // 3 & 4. Card hierarchy, no left colored accent bar, long text inline expand
    const cards = page.getByTestId('intimacy-card');
    await expect(cards).toHaveCount(3);
    await expect(page.getByTestId('intimacy-status-badge').first()).toBeVisible();
    await expect(page.getByTestId('request-row-script').first()).toContainText('劇本・');

    // Expand long invitation text without opening modal
    const expandBtn = page.getByTestId('intimacy-card-expand-toggle').first();
    await expect(expandBtn).toBeVisible();
    await expandBtn.click();
    await expect(expandBtn).toHaveText(/收合/);

    // 5. Status filter & search & sort
    await page.getByTestId('intimacy-filter-pending').click();
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('這週五晚上想跟你單獨約會');

    await page.getByTestId('intimacy-filter-all').click();
    await expect(cards).toHaveCount(3);

    await page.getByTestId('intimacy-search-input').fill('小香');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('隔壁被選走的小香');

    await page.getByTestId('intimacy-search-input').fill('');
    await page.getByTestId('intimacy-sort-select').selectOption('oldest');
    await expect(cards.first()).toContainText('今晚臨時加班好累');

    // Check date metadata on Sent tab
    await page.getByRole('tab', { name: /我發送的/ }).click();
    await expect(page.getByTestId('request-row-date-tag').first()).toContainText('吃頓好料');
    await expect(page.getByTestId('request-row-date-location').first()).toContainText('大稻埕餐酒館');

    // 6. Relationship warmth card in 成長 tab + sending a new Date invitation
    await page.getByTestId('nav-tab-grow').click();
    const growWarmthCard = page.getByTestId('relationship-warmth-card');
    await expect(growWarmthCard).toBeVisible();
    await expect(page.getByTestId('warmth-dates-month')).toBeVisible();
    await expect(page.getByTestId('warmth-latest-experience')).toBeVisible();
    await expect(page.getByTestId('warmth-memories-year')).toBeVisible();
    await expect(page.getByTestId('warmth-recent-initiative')).toContainText('彼此都有主動發起');

    // Launch Date invitation from Grow → Relationship Warmth card
    await page.getByTestId('warmth-plan-date-btn').click();
    await expect(page.getByTestId('date-invite-explainer')).toBeVisible();
    await page.getByTestId('date-theme-cafe').click();
    await page.getByTestId('date-location-input').fill('民生社區手沖咖啡館');
    await page.getByTestId('intimacy-preview-btn').click();
    await expect(page.getByTestId('date-confirm-location')).toContainText('民生社區手沖咖啡館');
    await page.getByTestId('intimacy-send-btn').click();

    // Verify new Date invitation appears immediately in 親密邀請紀錄 → 發送的
    await page.getByTestId('warmth-open-history-btn').click();
    await page.getByRole('tab', { name: /我發送的/ }).click();
    await expect(page.getByTestId('intimacy-card').first()).toContainText('民生社區手沖咖啡館');
  });
});
