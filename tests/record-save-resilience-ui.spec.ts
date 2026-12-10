import { test, expect, type Page, type Route } from '@playwright/test';

// 新增記錄 must survive a failed save. In production (Dec 2026) Safari dropped
// the POST /love-moments after the form had been open two minutes: the request
// never reached the server, the form closed anyway, and everything typed was
// lost. This covers:
//  1. one dropped connection → the save retries itself with the same client_id
//  2. the connection stays down → the form stays open with every field filled,
//     and pressing 保存 again (same client_id) saves it
//  3. a reload brings back the unsaved draft; 清空重寫 throws it away
//  4. the counter appears near a field's limit
//
// Stubs auth + love-moments like intimate-record-response-ui.spec.ts, so it
// needs no paired couple in the DB.

const FAKE_USER = { id: '11111111-1111-1111-1111-111111111111', email: 'a@x.test', nickname: 'A', selected_therapist: 'luma' };
const PARTNER_ID = '22222222-2222-2222-2222-222222222222';
const COUPLE_ID = '33333333-3333-3333-3333-333333333333';

const FIELDS = {
  description: '晚餐後一起散步，回家泡澡，聊了很久最近的工作',
  location: '家裡浴室',
  duration: '1小時以上',
  notes: '想記得今天她笑得很開心',
};

async function seedAuth(page: Page) {
  await page.addInitScript((user) => {
    localStorage.setItem('authToken', 'fake-jwt');
    localStorage.setItem('authUser', JSON.stringify(user));
    localStorage.setItem('authState', JSON.stringify({ user, isAuthenticated: true, partnerConnected: true }));
    localStorage.setItem('pairingPromptDismissed', 'true');
    localStorage.setItem('nudgeFirstRecordDone', 'true');
    localStorage.setItem('authTokenExpiresAt', new Date(Date.now() + 864e5).toISOString());
  }, FAKE_USER);

  // Catch-all first so the specific routes registered below win.
  await page.route('**/api/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) })
  );
  await page.route('**/api/couples**', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        couple: { id: COUPLE_ID, user1_id: FAKE_USER.id, user1_nickname: 'A', user2_id: PARTNER_ID, user2_nickname: 'B' },
      }),
    });
  });
  await page.route('**/api/auth/**', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, user: FAKE_USER, partnerConnected: true }),
    });
  });
}

// POST /love-moments stub: `failures` aborts that many posts first (no
// response at all, like the production failure), then answers 201 with a
// record carrying the client_id it was sent.
async function stubCreate(page: Page, failures: number) {
  const posts: Array<Record<string, unknown>> = [];
  let remaining = failures;
  await page.route('**/api/love-moments**', async (route: Route) => {
    const req = route.request();
    if (req.method() === 'GET' && /\/api\/love-moments(\?[^/]*)?$/.test(req.url())) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, love_moments: [], total: 0, page: 1, limit: 2000 }),
      });
    }
    if (req.method() !== 'POST' || !/\/api\/love-moments$/.test(req.url())) return route.fallback();
    const body = req.postDataJSON() as Record<string, unknown>;
    posts.push(body);
    if (remaining > 0) {
      remaining -= 1;
      return route.abort('connectionreset');
    }
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        love_moment: {
          id: body.client_id,
          moment_date: body.moment_date,
          notes: body.notes,
          description: body.description,
          duration: body.duration,
          location: body.location,
          roleplay_script: null,
          photo_id: null,
          photo_url: null,
          created_at: new Date().toISOString(),
          recorded_by: { id: FAKE_USER.id, nickname: 'A' },
        },
      }),
    });
  });
  return {
    posts,
    allowAll: () => { remaining = 0; },
  };
}

async function openAddForm(page: Page) {
  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');
  await page.getByTestId('nav-tab-us').click();
  await page.getByTestId('us-calendar-entry').click();
  await page.getByTestId('add-record-button').click();
  await expect(page.getByTestId('record-modal-heading')).toBeVisible({ timeout: 15000 });
}

async function fillAll(page: Page) {
  await page.getByTestId('record-description-input').fill(FIELDS.description);
  await page.getByTestId('record-location-input').fill(FIELDS.location);
  await page.getByTestId('record-duration-input').fill(FIELDS.duration);
  await page.getByTestId('record-notes-input').fill(FIELDS.notes);
}

async function expectFieldsKept(page: Page) {
  await expect(page.getByTestId('record-description-input')).toHaveValue(FIELDS.description);
  await expect(page.getByTestId('record-location-input')).toHaveValue(FIELDS.location);
  await expect(page.getByTestId('record-duration-input')).toHaveValue(FIELDS.duration);
  await expect(page.getByTestId('record-notes-input')).toHaveValue(FIELDS.notes);
}

test.describe('新增記錄 — a failed save never loses what was typed', () => {
  test('one dropped connection retries itself with the same client_id', async ({ page }) => {
    test.setTimeout(60000);
    await seedAuth(page);
    const create = await stubCreate(page, 1);
    await openAddForm(page);
    await fillAll(page);

    await page.getByTestId('record-submit-button').click();

    await expect(page.getByTestId('record-modal-heading')).toHaveCount(0, { timeout: 10000 });
    expect(create.posts).toHaveLength(2);
    expect(create.posts[0].client_id).toBeTruthy();
    expect(create.posts[1].client_id).toBe(create.posts[0].client_id);
  });

  test('when the connection stays down, the form stays open and saving again works', async ({ page }) => {
    test.setTimeout(60000);
    await seedAuth(page);
    const create = await stubCreate(page, 2); // the request and its automatic retry
    await openAddForm(page);
    await fillAll(page);

    await page.getByTestId('record-submit-button').click();

    await expect(page.getByText('記錄沒有送出')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('record-modal-heading')).toBeVisible();
    await expectFieldsKept(page);

    await page.getByTestId('record-submit-button').click();
    await expect(page.getByTestId('record-modal-heading')).toHaveCount(0, { timeout: 10000 });

    expect(create.posts).toHaveLength(3);
    const ids = new Set(create.posts.map((p) => p.client_id));
    expect(ids.size, 'every attempt of one record carries the same client_id').toBe(1);
  });

  test('a reload brings back the unsaved draft, and 清空重寫 discards it', async ({ page }) => {
    test.setTimeout(60000);
    await seedAuth(page);
    await stubCreate(page, 99);
    await openAddForm(page);
    await fillAll(page);
    // Let the debounced draft write land.
    await expect.poll(() => page.evaluate((id) => localStorage.getItem(`twogether.recordDraft:${id}`), FAKE_USER.id))
      .not.toBeNull();

    await page.reload();
    await page.getByTestId('nav-tab-us').click();
    await page.getByTestId('us-calendar-entry').click();
    await page.getByTestId('add-record-button').click();

    await expect(page.getByTestId('record-draft-restored')).toBeVisible({ timeout: 15000 });
    await expectFieldsKept(page);

    await page.getByTestId('record-draft-discard').click();
    await expect(page.getByTestId('record-description-input')).toHaveValue('');
    await expect(page.getByTestId('record-draft-restored')).toHaveCount(0);
    expect(await page.evaluate((id) => localStorage.getItem(`twogether.recordDraft:${id}`), FAKE_USER.id)).toBeNull();
  });

  test('the counter shows near a field limit and the input stops at it', async ({ page }) => {
    test.setTimeout(60000);
    await seedAuth(page);
    await stubCreate(page, 0);
    await openAddForm(page);

    const location = page.getByTestId('record-location-input');
    await expect(page.getByTestId('record-location-count')).toHaveCount(0);
    await location.fill('地'.repeat(250));
    await expect(location).toHaveValue('地'.repeat(200));
    await expect(page.getByTestId('record-location-count')).toContainText('200 / 200');
  });
});
