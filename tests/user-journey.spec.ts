import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import dotenv from 'dotenv';
import { Client } from 'pg';

// Tests run against the locked-down local test DB (see playwright.config.ts).
// Every user action (sign-up, login, logout, email change + confirmation link,
// wrong-password rejection, partner sign-up & pairing) is driven through the
// real browser UI — zero API shortcuts.
dotenv.config({ path: path.resolve(__dirname, '.env.test'), override: true });

const BACKEND_BASE = process.env.PLAYWRIGHT_BACKEND_BASE || 'http://localhost:8080';
const API = `${BACKEND_BASE}/api`;

// Fresh identities per run so the whole journey is repeatable.
const STAMP = Date.now();
const PRIMARY = {
  email: `journey-${STAMP}@twogether.app`,
  newEmail: `journey-${STAMP}-new@twogether.app`,
  nickname: 'Journey User',
  password: 'test123456',
};
const PARTNER = {
  email: `journey-partner-${STAMP}@twogether.app`,
  nickname: 'Journey Partner',
  password: 'test123456',
};

// --- DB helper (no inbox in tests, so we read the emailed confirmation token directly).
async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL not set; cannot run user-journey spec');
  const url = new URL(dbUrl);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error(`user-journey refusing to touch DB on host "${url.hostname}"`);
  }
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function expectToast(page: Page, text: string) {
  await expect(page.locator(`text=${text}`).first()).toBeVisible({ timeout: 8000 });
}

async function openAuthModal(page: Page, dismissPairingPrompt = true) {
  await page.addInitScript((dismiss) => {
    sessionStorage.setItem('tw_guest_tour_seen', '1');
    if (dismiss) localStorage.setItem('pairingPromptDismissed', 'true');
  }, dismissPairingPrompt);
  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');
  const loginButton = page.getByTestId('header-auth-button');
  await expect(loginButton).toBeVisible({ timeout: 20000 });
  await loginButton.click();
  await expect(page.getByTestId('auth-modal-heading')).toBeVisible({ timeout: 5000 });
}

async function loginUI(page: Page, email: string, password: string) {
  await openAuthModal(page);
  await page.getByTestId('auth-email-input').fill(email);
  await page.getByTestId('auth-password-input').fill(password);
  const resp = page
    .waitForResponse((r) => r.url().includes('/auth/login'), { timeout: 15000 })
    .catch(() => null);
  await page.getByTestId('auth-submit-button').click();
  await resp;
  await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
}

async function logoutUI(page: Page) {
  await page.getByTestId('user-menu-toggle').click();
  await page.getByText('登出', { exact: true }).click();
  await expect(page.getByTestId('header-auth-button')).toBeVisible({ timeout: 10000 });
}

// Serial: each step builds on the previous one's account state.
test.describe.serial('Full user journey: sign up → log in → change email → pair (UI E2E)', () => {
  test('sign up creates an account and lands logged in', async ({ page }) => {
    await openAuthModal(page);

    await page.getByText('還沒帳號？立即註冊').click();
    await page.locator('#register-email').fill(PRIMARY.email);
    await page.locator('#register-nickname').fill(PRIMARY.nickname);
    await page.locator('#register-password').fill(PRIMARY.password);
    await page.locator('#register-confirm-password').fill(PRIMARY.password);

    const [registerResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/auth/register'), { timeout: 15000 }),
      page.getByTestId('auth-submit-button').click(),
    ]);
    expect(registerResp.status(), 'register should return 201').toBe(201);

    await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });

    // One-time「認識你的 AI 諮商師」onboarding step appears after sign-up.
    await expect(page.getByTestId('ai-companion-onboarding')).toBeVisible({ timeout: 10000 });
    await page.getByTestId('ai-companion-option-sophie').click();
    await page.getByTestId('ai-companion-continue').click();
    await expect(page.getByTestId('ai-companion-onboarding')).not.toBeVisible({ timeout: 10000 });
  });

  test('log out, then log back in with the sign-up email', async ({ page }) => {
    await loginUI(page, PRIMARY.email, PRIMARY.password);
    await logoutUI(page);
    await loginUI(page, PRIMARY.email, PRIMARY.password);
  });

  test('change the login email and confirm via the emailed link in browser', async ({ page }) => {
    await loginUI(page, PRIMARY.email, PRIMARY.password);

    // Open Settings from the user menu and start an email change.
    await page.getByTestId('user-menu-toggle').click();
    await page.getByTestId('user-menu-settings').click();

    await page.getByTestId('change-email-button').click();
    await page.getByTestId('new-email-input').fill(PRIMARY.newEmail);
    await page.getByTestId('email-change-password-input').fill(PRIMARY.password);

    const [changeResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/auth/user/email') && r.request().method() === 'PUT', { timeout: 15000 }),
      page.getByTestId('submit-email-change').click(),
    ]);
    expect(changeResp.status(), 'email change request should succeed').toBe(200);
    await expectToast(page, '確認信已寄出');

    // Read the pending confirmation token from DB (no SMTP inbox in tests).
    const token = await withDb(async (db) => {
      const r = await db.query(
        'SELECT email, pending_email, pending_email_token FROM users WHERE email = $1',
        [PRIMARY.email]
      );
      expect(r.rows.length, 'original account still keyed by old email').toBe(1);
      expect(r.rows[0].pending_email).toBe(PRIMARY.newEmail);
      expect(r.rows[0].pending_email_token).toBeTruthy();
      return r.rows[0].pending_email_token as string;
    });

    // Open the emailed confirmation link in the real browser.
    await page.goto(`${API}/auth/confirm-email-change?token=${encodeURIComponent(token)}`);
    await expect(page.getByText('Email 已更新')).toBeVisible({ timeout: 10000 });

    // Log out cleanly, then verify via the real Login UI that the old email fails
    // and the new email succeeds.
    await page.goto('/');
    await logoutUI(page);

    await page.getByTestId('header-auth-button').click();
    await expect(page.getByTestId('auth-modal-heading')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('auth-email-input').fill(PRIMARY.email);
    await page.getByTestId('auth-password-input').fill(PRIMARY.password);
    const [oldLoginResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/auth/login'), { timeout: 15000 }),
      page.getByTestId('auth-submit-button').click(),
    ]);
    expect(oldLoginResp.status(), 'old email should be rejected with 401').toBe(401);
    await expectToast(page, '登錄信息錯誤');

    await page.getByTestId('auth-email-input').fill(PRIMARY.newEmail);
    await page.getByTestId('auth-password-input').fill(PRIMARY.password);
    const [newLoginResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/auth/login'), { timeout: 15000 }),
      page.getByTestId('auth-submit-button').click(),
    ]);
    expect(newLoginResp.status(), 'new email should log in with 200').toBe(200);
    await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
  });

  test('wrong password is rejected with a specific reason (and no logout)', async ({ page }) => {
    await loginUI(page, PRIMARY.newEmail, PRIMARY.password);
    await page.getByTestId('user-menu-toggle').click();
    await page.getByTestId('user-menu-settings').click();

    await page.getByTestId('change-email-button').click();
    await page.getByTestId('new-email-input').fill(`journey-${STAMP}-other@twogether.app`);
    await page.getByTestId('email-change-password-input').fill('definitely-wrong');
    await page.getByTestId('submit-email-change').click();

    await expectToast(page, '目前密碼不正確');
    // A 400 (not 401) means the session survives — user menu is still here.
    await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 5000 });
  });

  test('pair with a partner through the Settings UI and see connected state on both sides', async ({ page, browser }) => {
    // Primary user logs in via UI and generates a pairing code in Settings.
    await loginUI(page, PRIMARY.newEmail, PRIMARY.password);
    await page.getByTestId('user-menu-toggle').click();
    await page.getByTestId('user-menu-settings').click();

    const [codeResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/couples/pairing-code') && r.request().method() === 'POST', { timeout: 15000 }),
      page.getByRole('button', { name: '生成配對碼' }).click(),
    ]);
    expect(codeResp.status()).toBe(200);
    const codeBadge = page.locator('span.font-mono.text-lg').first();
    await expect(codeBadge).toBeVisible({ timeout: 10000 });
    const pairingCode = (await codeBadge.textContent())?.trim() || '';
    expect(pairingCode).toMatch(/^[A-Z0-9]{8}$/);

    // Partner signs up via UI in a fresh browser context and pairs with the code in Settings.
    const partnerCtx = await browser.newContext();
    const partnerPage = await partnerCtx.newPage();
    try {
      await openAuthModal(partnerPage, false);
      await partnerPage.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
      await partnerPage.locator('#register-email').fill(PARTNER.email);
      await partnerPage.locator('#register-nickname').fill(PARTNER.nickname);
      await partnerPage.locator('#register-password').fill(PARTNER.password);
      await partnerPage.locator('#register-confirm-password').fill(PARTNER.password);

      const [regResp] = await Promise.all([
        partnerPage.waitForResponse((r) => r.url().includes('/auth/register'), { timeout: 15000 }),
        partnerPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(regResp.status()).toBe(201);

      await expect(partnerPage.getByTestId('ai-companion-onboarding')).toBeVisible({ timeout: 10000 });
      await partnerPage.getByTestId('ai-companion-option-sophie').click();
      await partnerPage.getByTestId('ai-companion-continue').click();
      await expect(partnerPage.getByTestId('ai-companion-onboarding')).toHaveCount(0, { timeout: 10000 });

      await partnerPage.getByRole('button', { name: '使用配對碼配對' }).click();
      await partnerPage.locator('#pairing-code-input').fill(pairingCode);
      const [acceptResp] = await Promise.all([
        partnerPage.waitForResponse((r) => r.url().includes('/api/pairing-requests/accept-code'), { timeout: 15000 }),
        partnerPage.getByRole('button', { name: '配對', exact: true }).click(),
      ]);
      expect(acceptResp.status()).toBe(200);
      await expect(partnerPage.getByTestId('header-intimacy-button')).toBeVisible({ timeout: 15000 });
    } finally {
      await partnerCtx.close();
    }

    // Reload Primary's page: the 親密邀請 button only renders for a connected couple.
    await page.reload();
    await expect(page.getByTestId('header-intimacy-button')).toBeVisible({ timeout: 15000 });
  });
});
