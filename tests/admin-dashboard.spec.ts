import { test, expect, type Page } from '@playwright/test';

// E2E for the /admin dashboard (Basic-Auth gated, served by the Express backend
// on :8080). The dashboard's interactivity lives in one inline <script>, so a
// single syntax error there silently kills ALL of it (tabs stop switching, data
// never loads) — which is exactly the "Invalid or unexpected token" regression
// this suite guards against. We assert: (1) no uncaught page errors, (2) every
// tab switches, (3) the Q&A pool + reviews tabs actually function.

const BACKEND_BASE = process.env.PLAYWRIGHT_BACKEND_BASE || 'http://localhost:8080';
const ADMIN_PW = process.env.ADMIN_PASSWORD || 'test-admin-pw';

// Basic-Auth for every request in this file.
test.use({ httpCredentials: { username: 'admin', password: ADMIN_PW } });

// Collect uncaught errors from the page. A broken inline <script> (e.g. an
// unescaped newline inside a JS string) surfaces here as a 'pageerror'.
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test.describe('Admin dashboard', () => {
  // Guards the reported "更新失敗: toggle 500" — the feature_flags table was
  // missing because a duplicate migration version silently skipped it.
  test('feature flags: list + toggle show_weekly_average works', async ({ page }) => {
    const listRes = await page.request.get(`${BACKEND_BASE}/api/admin/feature-flags`);
    expect(listRes.ok(), await listRes.text()).toBeTruthy();
    const list = await listRes.json();
    const flag = (list.flags || []).find((f: { key: string }) => f.key === 'show_weekly_average');
    expect(flag, 'show_weekly_average flag is listed').toBeTruthy();

    // Toggle ON — this is the call that returned 500 when the table was absent.
    const onRes = await page.request.post(
      `${BACKEND_BASE}/api/admin/feature-flags/show_weekly_average`,
      { data: { enabled: true } },
    );
    expect(onRes.status(), await onRes.text()).toBe(200);
    expect((await onRes.json()).enabled).toBe(true);

    // Toggle back OFF to leave a clean state.
    const offRes = await page.request.post(
      `${BACKEND_BASE}/api/admin/feature-flags/show_weekly_average`,
      { data: { enabled: false } },
    );
    expect(offRes.status()).toBe(200);
    expect((await offRes.json()).enabled).toBe(false);
  });

  test('loads with no script errors and every tab switches', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(`${BACKEND_BASE}/admin`);
    await page.waitForLoadState('domcontentloaded');

    // Default panel is the funnel.
    await expect(page.locator('#panel-funnel')).toHaveClass(/active/);

    // Each tab activates its panel — proves the inline script parsed and the
    // delegated click handler is live.
    for (const panel of ['pages', 'retention', 'therapists', 'reviews', 'pool']) {
      await page.locator(`.tab[data-panel="${panel}"]`).click();
      await expect(page.locator(`#panel-${panel}`)).toHaveClass(/active/);
    }

    expect(errors, `uncaught page errors: ${errors.join(' | ')}`).toEqual([]);
  });

  test('Q&A revenue pool: create then compute shows shares', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(`${BACKEND_BASE}/admin`);
    await page.locator('.tab[data-panel="pool"]').click();
    await expect(page.locator('#panel-pool')).toHaveClass(/active/);

    const month = new Date().toISOString().slice(0, 7); // YYYY-MM (month input format)
    await page.fill('#poolMonth', month);
    await page.fill('#poolAmount', '1000');
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/qa/pools') && r.request().method() === 'POST', { timeout: 15000 }),
      page.click('#poolCreate'),
    ]);

    // The new pool appears in the table (idempotent: re-runs update the row).
    await expect(page.locator('#poolsTable')).toContainText(month, { timeout: 10000 });

    // Compute the split → the per-therapist shares detail becomes visible.
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/compute') && r.request().method() === 'POST', { timeout: 15000 }),
      page.locator('#poolsTable button[data-pool="compute"]').first().click(),
    ]);
    await expect(page.locator('#poolDetail')).toBeVisible({ timeout: 10000 });

    expect(errors, `uncaught page errors: ${errors.join(' | ')}`).toEqual([]);
  });

  test('reviews moderation tab loads its table', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(`${BACKEND_BASE}/admin`);
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/therapists/reviews'), { timeout: 15000 }),
      page.locator('.tab[data-panel="reviews"]').click(),
    ]);
    await expect(page.locator('#reviewsTable')).toBeVisible();
    expect(errors, `uncaught page errors: ${errors.join(' | ')}`).toEqual([]);
  });

  test('AI usage tab loads its aggregates', async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(`${BACKEND_BASE}/admin`);
    // The AI usage tab is the last tab; on narrow viewports the wrapped tab row
    // can overlap, so force the click (it still fires the lazy-load handler).
    await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/api/admin/ai-usage') && r.request().method() === 'GET',
        { timeout: 15000 }
      ),
      page.locator('.tab[data-panel="ai-usage"]').click({ force: true }),
    ]);
    await expect(page.locator('#panel-ai-usage')).toHaveClass(/active/);
    // The summary cards and per-scenario table render (even with zero rows).
    await expect(page.locator('#aiUsageCards .card').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#aiUsageKindTable')).toBeVisible();
    expect(errors, `uncaught page errors: ${errors.join(' | ')}`).toEqual([]);
  });

  test('can delete an account registered via UI from the recent-users table', async ({ page, browser }) => {
    const email = `admindel-${Date.now()}@example.com`;
    const userCtx = await browser.newContext();
    const userPage = await userCtx.newPage();
    try {
      await userPage.addInitScript(() => {
        localStorage.setItem('pairingPromptDismissed', 'true');
        sessionStorage.setItem('tw_guest_tour_seen', '1');
      });
      await userPage.goto('/');
      await userPage.getByTestId('header-auth-button').click();
      await userPage.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
      await userPage.locator('#register-email').fill(email);
      await userPage.locator('#register-nickname').fill('AdminDelMe');
      await userPage.locator('#register-password').fill('test123456');
      await userPage.locator('#register-confirm-password').fill('test123456');
      const [regResp] = await Promise.all([
        userPage.waitForResponse((r) => r.url().includes('/auth/register') && r.request().method() === 'POST', { timeout: 15000 }),
        userPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(regResp.status()).toBe(201);
      await expect(userPage.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
    } finally {
      await userCtx.close();
    }

    await page.goto(`${BACKEND_BASE}/admin`);
    const sel = `#usersTable button[data-del-user][data-email="${email}"]`;
    await expect(page.locator(sel)).toBeVisible({ timeout: 15000 });

    // The delete button confirms via window.confirm — accept it.
    page.once('dialog', (d) => d.accept());
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/admin/users/') && r.request().method() === 'DELETE'),
      page.locator(sel).click(),
    ]);
    expect(resp.status()).toBe(200);

    // Row is gone after the table reloads.
    await expect(page.locator(sel)).toHaveCount(0, { timeout: 10000 });
  });

  test('auth conversion funnel & failure alerts track real UI sign-up and login flows', async ({ page, browser }) => {
    const errors = trackPageErrors(page);
    const stamp = Date.now();
    const email = `e2econv-${stamp}@twogether.app`;
    const password = 'Password123!';

    // Drive every auth action through the real frontend UI in a fresh user browser context.
    const userCtx = await browser.newContext();
    const userPage = await userCtx.newPage();
    try {
      await userPage.addInitScript(() => {
        localStorage.setItem('pairingPromptDismissed', 'true');
        sessionStorage.setItem('tw_guest_tour_seen', '1');
      });
      await userPage.goto('/');
      await expect(userPage.getByTestId('header-auth-button')).toBeVisible({ timeout: 20000 });

      // 1. Open AuthModal (fires /api/track/auth-modal beacon).
      const modalBeaconPromise = userPage.waitForResponse(
        (r) => r.url().includes('/api/track/auth-modal') && r.request().method() === 'POST',
        { timeout: 10000 }
      );
      await userPage.getByTestId('header-auth-button').click();
      await expect(userPage.getByTestId('auth-modal')).toBeVisible({ timeout: 10000 });
      expect((await modalBeaconPromise).status()).toBe(204);

      // 2. Client-side validation failure in Register UI (fires /api/track/client-log).
      await userPage.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
      await userPage.locator('#register-email').fill(email);
      await userPage.locator('#register-nickname').fill('ConversionE2E');
      await userPage.locator('#register-password').fill(password);
      await userPage.locator('#register-confirm-password').fill('WrongConfirm1!');
      const clientLogPromise = userPage.waitForResponse(
        (r) => r.url().includes('/api/track/client-log') && r.request().method() === 'POST',
        { timeout: 10000 }
      );
      await userPage.getByTestId('auth-submit-button').click();
      expect((await clientLogPromise).status()).toBe(204);
      await expect(userPage.getByText('密碼不匹配').first()).toBeVisible({ timeout: 8000 });

      // 3. Successful registration via UI (201) → complete companion onboarding → log out.
      await userPage.locator('#register-confirm-password').fill(password);
      const [okReg] = await Promise.all([
        userPage.waitForResponse((r) => r.url().includes('/auth/register') && r.request().method() === 'POST', { timeout: 15000 }),
        userPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(okReg.status()).toBe(201);
      await expect(userPage.getByTestId('ai-companion-onboarding')).toBeVisible({ timeout: 10000 });
      await userPage.getByTestId('ai-companion-option-sophie').click();
      await userPage.getByTestId('ai-companion-continue').click();
      await expect(userPage.getByTestId('ai-companion-onboarding')).toHaveCount(0, { timeout: 10000 });

      await userPage.getByTestId('user-menu-toggle').click();
      await userPage.getByText('登出', { exact: true }).click();
      await expect(userPage.getByTestId('header-auth-button')).toBeVisible({ timeout: 10000 });

      // 4. Duplicate registration via UI (409 email_already_registered).
      await userPage.getByTestId('header-auth-button').click();
      await userPage.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
      await userPage.locator('#register-email').fill(email);
      await userPage.locator('#register-nickname').fill('ConversionE2E');
      await userPage.locator('#register-password').fill(password);
      await userPage.locator('#register-confirm-password').fill(password);
      const [dupReg] = await Promise.all([
        userPage.waitForResponse((r) => r.url().includes('/auth/register') && r.request().method() === 'POST', { timeout: 15000 }),
        userPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(dupReg.status()).toBe(409);
      await expect(userPage.getByText('此電子郵件已被註冊').first()).toBeVisible({ timeout: 8000 });

      // 5. Switch to Login via UI: unknown email (401 user_not_found).
      await userPage.getByRole('button', { name: '已有帳號？立即登入' }).click();
      await userPage.getByTestId('auth-email-input').fill(`nobody-${stamp}@twogether.app`);
      await userPage.getByTestId('auth-password-input').fill(password);
      const [unknownLogin] = await Promise.all([
        userPage.waitForResponse((r) => r.url().includes('/auth/login') && r.request().method() === 'POST', { timeout: 15000 }),
        userPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(unknownLogin.status()).toBe(401);

      // 6. Wrong password via UI (401 invalid_password).
      await userPage.getByTestId('auth-email-input').fill(email);
      await userPage.getByTestId('auth-password-input').fill('wrong-password-123');
      const [wrongPwLogin] = await Promise.all([
        userPage.waitForResponse((r) => r.url().includes('/auth/login') && r.request().method() === 'POST', { timeout: 15000 }),
        userPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(wrongPwLogin.status()).toBe(401);

      // 7. Successful login via UI (200).
      await userPage.getByTestId('auth-password-input').fill(password);
      const [okLogin] = await Promise.all([
        userPage.waitForResponse((r) => r.url().includes('/auth/login') && r.request().method() === 'POST', { timeout: 15000 }),
        userPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(okLogin.status()).toBe(200);
      await expect(userPage.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
    } finally {
      await userCtx.close();
    }

    // 8. Verify /admin dashboard surfaces conversion rates, failure alert banner, and masked failure logs.
    await page.goto(`${BACKEND_BASE}/admin`);
    await expect(page.locator('#authAlertBanner')).toContainText('註冊／登入失敗監控', { timeout: 15000 });
    await expect(page.locator('#authConversionCards')).toContainText('註冊成功率');
    await expect(page.locator('#authConversionCards')).toContainText('登入成功率');
    await expect(page.locator('#authConversionCards')).toContainText('%');
    await expect(page.locator('#authFailureTable')).toContainText('Email 已被註冊');
    await expect(page.locator('#authFailureTable')).toContainText('帳號不存在');
    await expect(page.locator('#authFailureTable')).toContainText('密碼錯誤');
    await expect(page.locator('#authRecentFailuresTable')).toContainText('e2***@twogether.app');
    await expect(page.locator('#authRecentFailuresTable')).toContainText('no***@twogether.app');
    await expect(page.locator('#authDailyTable tbody tr').first()).toContainText('%');

    expect(errors, `uncaught page errors: ${errors.join(' | ')}`).toEqual([]);
  });
});
