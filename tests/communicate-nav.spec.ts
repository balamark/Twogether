import { test, expect } from '@playwright/test';
import { seedAuth, seedClosure, seedQuota, EVENT_TITLE } from './helpers/closure';

// 對話 lands straight on 說開一件事 (its core). The sibling destinations live
// in a sticky title dropdown (對話 / <current> ⌄) present on every 對話-family
// view, so you hop between them without going back. Re-tapping the 對話 tab in
// the bottom bar opens the same menu.
//
// What this pins: the direct landing, the three-option menu, jumping between
// destinations, and that the switcher is still there on a destination page.

test.describe('對話 — a persistent switcher over 說開一件事', () => {
  test.beforeEach(async ({ page }) => {
    await seedAuth(page);
    await seedQuota(page, 1, 10);
    await seedClosure(page, { event: { status: 'open' } });
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await page.getByTestId('nav-tab-talk').click();
  });

  test('對話 opens 說開一件事 directly, with a three-option dropdown and no sub-tab row', async ({
    page,
  }) => {
    test.setTimeout(60000);

    // Landed on 說開一件事, not a hub screen.
    await expect(page.getByRole('heading', { name: /說開一件事/ })).toBeVisible();
    await expect(page.locator(`text=${EVENT_TITLE}`).first()).toBeVisible();

    // The menu is folded until opened; it carries three options, with
    // 說開一件事 active. 情緒檢查 moved to the profile menu and 我們的牆 to a
    // card on 我們.
    await expect(page.getByTestId('talk-switcher')).toBeVisible();
    await expect(page.getByTestId('talk-switcher-toggle')).toContainText('說開一件事');
    await expect(page.getByTestId('talk-roleplay-entry')).toHaveCount(0);
    await page.getByTestId('talk-switcher-toggle').click();
    for (const id of [
      'talk-events-entry',
      'talk-roleplay-entry',
      'talk-therapists-entry',
    ]) {
      await expect(page.getByTestId(id)).toBeVisible();
    }
    await expect(page.getByTestId('talk-conflict-entry')).toHaveCount(0);
    await expect(page.getByTestId('talk-wall-entry')).toHaveCount(0);
    await expect(page.getByTestId('talk-events-entry')).toHaveAttribute('aria-selected', 'true');

    // The old sub-tab row is gone; so is the events 歷史／開始對話／分析 pill row.
    await expect(page.getByTestId('communicate-subtab-events')).toHaveCount(0);
    await expect(page.getByTestId('communicate-subtab-harmony')).toHaveCount(0);
    await expect(page.getByTestId('events-compose-button')).toBeVisible();
    // No page hero (the switcher names the page); 開始對話 floats; 分析 moved
    // to 成長, reached from a quiet link under the list.
    await expect(page.getByTestId('events-hero')).toHaveCount(0);
    await expect(page.getByTestId('events-analytics-button')).toHaveCount(0);
    await expect(page.getByTestId('event-status-bar').first()).toBeVisible();
    await page.getByTestId('events-insights-link').click();
    await expect(page.getByTestId('nav-tab-grow')).toHaveAttribute('aria-current', 'page');
  });

  test('the switcher jumps straight to a sibling, and is still there when you arrive', async ({
    page,
  }) => {
    test.setTimeout(60000);

    await page.getByTestId('talk-switcher-toggle').click();
    await page.getByTestId('talk-roleplay-entry').click();
    // Still switchable from here — no going back to find the others.
    await expect(page.getByTestId('talk-switcher')).toBeVisible();
    await expect(page.getByTestId('talk-switcher-toggle')).toContainText('角色扮演');

    // Re-tapping the active 對話 tab opens the menu instead of resetting.
    await page.getByTestId('nav-tab-talk').click();
    await expect(page.getByTestId('talk-roleplay-entry')).toHaveAttribute('aria-selected', 'true');

    // Hop back to 說開一件事 from the destination itself.
    await page.getByTestId('talk-events-entry').click();
    await expect(page.getByRole('heading', { name: /說開一件事/ })).toBeVisible();
  });

  test('情緒檢查 opens from the profile menu, and 我們的牆 from the 我們 menu', async ({
    page,
  }) => {
    test.setTimeout(60000);

    await page.getByTestId('user-menu-toggle').click();
    await page.getByTestId('user-menu-emotion-check').click();
    await expect(page.getByRole('heading', { name: /接住情緒/ })).toBeVisible();
    await expect(page.getByTestId('talk-switcher')).toHaveCount(0);

    await page.getByTestId('nav-tab-us').click();
    await page.getByTestId('us-wall-card').click();
    await expect(page.getByTestId('nav-tab-us')).toBeVisible();
    await expect(page.getByTestId('talk-switcher')).toHaveCount(0);
    await expect(page.getByTestId('us-switcher-toggle')).toContainText('我們的牆');
  });

  test('寫下我的情緒，讓對方接住 lands on the composer, not the history list', async ({
    page,
  }) => {
    test.setTimeout(60000);

    await page.getByTestId('user-menu-toggle').click();
    await page.getByTestId('user-menu-emotion-check').click();
    await page.getByTestId('conflict-compose-event').click();

    await expect(page.getByTestId('compose-raw-input')).toBeVisible();

    // Consume-once: leaving and coming back must NOT drop you in the composer
    // again.
    await page.getByTestId('user-menu-toggle').click();
    await page.getByTestId('user-menu-emotion-check').click();
    await page.getByTestId('nav-tab-talk').click();
    await expect(page.getByTestId('events-compose-button')).toBeVisible();
    await expect(page.getByTestId('compose-raw-input')).toHaveCount(0);
  });
});

// 我們 works like 對話: 記錄時光 and 我們的牆 fold into a sticky title dropdown
// (我們 / <current> ⌄) on 總覽, 記錄時光 and 我們的牆 — and tapping the 我們 tab
// opens it straight away, from anywhere.
test.describe('我們 — a dropdown with 總覽／記錄時光／我們的牆', () => {
  test.beforeEach(async ({ page }) => {
    await seedAuth(page);
    await seedQuota(page, 1, 10);
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
  });

  test('tapping 我們 opens the three-option menu; it follows you to each page', async ({ page }) => {
    test.setTimeout(60000);

    await page.getByTestId('nav-tab-us').click();
    await expect(page.getByTestId('us-view')).toBeVisible();
    await expect(page.getByTestId('us-switcher-menu')).toBeVisible();
    for (const id of ['us-overview-entry', 'us-calendar-entry', 'us-wall-card']) {
      await expect(page.getByTestId(id)).toBeVisible();
    }
    await expect(page.getByTestId('us-overview-entry')).toHaveAttribute('aria-selected', 'true');

    // Pick 記錄時光: the menu closes and the switcher names the page.
    await page.getByTestId('us-calendar-entry').click();
    await expect(page.getByTestId('us-switcher-menu')).toHaveCount(0);
    await expect(page.getByTestId('us-switcher-toggle')).toContainText('記錄時光');
    await expect(page.getByTestId('nav-tab-us')).toHaveAttribute('aria-current', 'page');

    // Tapping 我們 again opens the menu instead of resetting to 總覽.
    await page.getByTestId('nav-tab-us').click();
    await expect(page.getByTestId('us-calendar-entry')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('us-wall-card').click();
    await expect(page.getByTestId('us-switcher-toggle')).toContainText('我們的牆');

    // The title row toggles it too, like 對話's.
    await page.getByTestId('us-switcher-toggle').click();
    await page.getByTestId('us-overview-entry').click();
    await expect(page.getByTestId('us-view')).toBeVisible();
  });
});
