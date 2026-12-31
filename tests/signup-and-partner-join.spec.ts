import { test, expect, type Page } from '@playwright/test';

// True end-to-end UI tests for the acquisition & pairing flows. Every single
// step drives the real browser UI (no direct API shortcuts or stubbed responses):
//   1. Brand-new visitor signs up via AuthModal UI → AI companion onboarding →
//      automatic post-signup partner invite modal → real /pairing/accept?token=... link.
//   2. Brand-new partner opens the invite link in a separate browser context →
//      signs up via AuthModal UI → auto-accepts and enters connected couple UI.
//   3. Two brand-new users sign up via UI and pair using a pairing code generated
//      and entered inside the Settings UI.
//   4. Email-addressed invite rejects a different user signing up via UI with
//      an actionable error toast and keeps them unpaired.

const STAMP = Date.now();

async function openAuthModal(page: Page) {
  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');
  const loginButton = page.getByTestId('header-auth-button');
  await expect(loginButton).toBeVisible({ timeout: 20000 });
  await loginButton.click();
  await expect(page.getByTestId('auth-modal-heading')).toBeVisible({ timeout: 10000 });
}

async function signUpViaUI(
  page: Page,
  user: { email: string; nickname: string; password: string }
) {
  await page.addInitScript(() => {
    sessionStorage.setItem('tw_guest_tour_seen', '1');
  });
  await openAuthModal(page);
  await page.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
  await expect(page.locator('#register-email')).toBeVisible({ timeout: 10000 });

  await page.locator('#register-email').fill(user.email);
  await page.locator('#register-nickname').fill(user.nickname);
  await page.locator('#register-password').fill(user.password);
  await page.locator('#register-confirm-password').fill(user.password);

  const [registerResp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/auth/register') && r.request().method() === 'POST', { timeout: 15000 }),
    page.getByTestId('auth-submit-button').click(),
  ]);
  expect(registerResp.status(), 'register should return 201').toBe(201);

  // Auto-logged-in → complete one-time AI companion onboarding via UI.
  await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ai-companion-onboarding')).toBeVisible({ timeout: 10000 });
  await page.getByTestId('ai-companion-option-sophie').click();
  await page.getByTestId('ai-companion-continue').click();
  await expect(page.getByTestId('ai-companion-onboarding')).toHaveCount(0, { timeout: 10000 });
}

async function loginUI(page: Page, email: string, password: string) {
  await page.addInitScript(() => {
    localStorage.setItem('pairingPromptDismissed', 'true');
    sessionStorage.setItem('tw_guest_tour_seen', '1');
  });
  await openAuthModal(page);
  await page.getByTestId('auth-email-input').fill(email);
  await page.getByTestId('auth-password-input').fill(password);
  const [loginResp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/auth/login') && r.request().method() === 'POST', { timeout: 15000 }),
    page.getByTestId('auth-submit-button').click(),
  ]);
  expect(loginResp.status(), 'login should return 200').toBe(200);
  await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
}

test.describe.serial('New user sign-up and partner joining via invite link (UI E2E)', () => {
  const userA = {
    email: `signup-a-${STAMP}@twogether.app`,
    nickname: '邀請人小嵐',
    password: 'Password123!',
  };
  const userB = {
    email: `signup-b-${STAMP}@twogether.app`,
    nickname: '小宇',
    password: 'Password123!',
  };
  let inviteLink = '';

  test('new visitor signs up via UI, picks AI companion, and generates a partner invite link', async ({ page }) => {
    // Do NOT pre-dismiss pairingPromptDismissed so we verify the real post-signup invite flow.
    await page.addInitScript(() => {
      sessionStorage.setItem('tw_guest_tour_seen', '1');
    });

    await openAuthModal(page);

    // Regression guard: switching to partner-code mode and clicking
    // "還沒帳號？立即註冊" must open the Register form, not bounce back to Login.
    await page.getByRole('button', { name: '已有帳號？連接伴侶' }).click();
    await expect(page.locator('#partner-code')).toBeVisible();
    await page.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
    await expect(page.locator('#register-email')).toBeVisible();

    // First verify client-side validation error surfaces clearly on password mismatch.
    await page.locator('#register-email').fill(userA.email);
    await page.locator('#register-nickname').fill(userA.nickname);
    await page.locator('#register-password').fill(userA.password);
    await page.locator('#register-confirm-password').fill('Different999!');
    await page.getByTestId('auth-submit-button').click();
    await expect(page.getByText('密碼不匹配').first()).toBeVisible({ timeout: 8000 });

    // Fix confirm password and complete real registration.
    await page.locator('#register-confirm-password').fill(userA.password);
    const [registerResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/auth/register') && r.request().method() === 'POST', { timeout: 15000 }),
      page.getByTestId('auth-submit-button').click(),
    ]);
    expect(registerResp.status(), 'register should return 201').toBe(201);

    // Lands logged in and immediately walks through AI companion onboarding.
    await expect(page.getByTestId('user-menu-toggle')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('ai-companion-onboarding')).toBeVisible({ timeout: 10000 });
    await page.getByTestId('ai-companion-option-sophie').click();
    await page.getByTestId('ai-companion-continue').click();
    await expect(page.getByTestId('ai-companion-onboarding')).toHaveCount(0, { timeout: 10000 });

    // Right after companion onboarding, the "邀請你的伴侶" modal appears for unpaired users.
    const emailInput = page.getByPlaceholder('partner@example.com');
    await expect(emailInput).toBeVisible({ timeout: 10000 });
    await emailInput.fill(userB.email);

    const [inviteResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/pairing-requests') && r.request().method() === 'POST', { timeout: 15000 }),
      page.getByRole('button', { name: /發送邀請連結/ }).click(),
    ]);
    expect(inviteResp.status(), 'pairing invite should return 201').toBe(201);

    // PairingInviteShare displays the real /pairing/accept?token=... link.
    const codeEl = page.locator('code', { hasText: '/pairing/accept?token=' }).first();
    await expect(codeEl).toBeVisible({ timeout: 10000 });
    inviteLink = (await codeEl.textContent())?.trim() || '';
    expect(inviteLink).toContain('/pairing/accept?token=');
  });

  test('partner opens the invite link, signs up via UI, and auto-pairs', async ({ browser }) => {
    expect(inviteLink, 'inviteLink from previous test must be present').toContain('/pairing/accept?token=');

    // Fresh browser context simulates Partner B on their own device.
    const partnerContext = await browser.newContext();
    const partnerPage = await partnerContext.newPage();
    try {
      await partnerPage.addInitScript(() => {
        sessionStorage.setItem('tw_guest_tour_seen', '1');
      });

      const inviteUrl = new URL(inviteLink);
      await partnerPage.goto(`${inviteUrl.pathname}${inviteUrl.search}`);
      await partnerPage.waitForLoadState('domcontentloaded');

      // PairingInvitationHandler displays User A's nickname and the accept button.
      await expect(partnerPage.getByText('一份來自')).toBeVisible({ timeout: 15000 });
      await expect(partnerPage.getByText(userA.nickname)).toBeVisible({ timeout: 10000 });

      // Clicking accept while logged out prompts Partner B to sign in / sign up.
      await partnerPage.getByRole('button', { name: /接受邀請/ }).click();
      await expect(partnerPage.getByTestId('auth-modal')).toBeVisible({ timeout: 10000 });

      // Partner B registers a brand-new account via UI.
      await partnerPage.getByRole('button', { name: '還沒帳號？立即註冊' }).click();
      await partnerPage.locator('#register-email').fill(userB.email);
      await partnerPage.locator('#register-nickname').fill(userB.nickname);
      await partnerPage.locator('#register-password').fill(userB.password);
      await partnerPage.locator('#register-confirm-password').fill(userB.password);

      const acceptPromise = partnerPage.waitForResponse(
        (r) => r.url().includes('/api/pairing-requests/accept/') && r.request().method() === 'POST',
        { timeout: 20000 }
      );
      const registerPromise = partnerPage.waitForResponse(
        (r) => r.url().includes('/auth/register') && r.request().method() === 'POST',
        { timeout: 15000 }
      );

      await partnerPage.getByTestId('auth-submit-button').click();

      const regResp = await registerPromise;
      expect(regResp.status(), 'partner registration should return 201').toBe(201);

      // Once registered, PairingInvitationHandler auto-accepts the invitation and
      // immediately triggers window.location.reload() into the paired state.
      const acceptResp = await acceptPromise;
      expect(acceptResp.status(), 'pairing invitation accept should return 200').toBe(200);

      // After reload, URL is normalized to '/' and connected couple UI is active.
      await expect(partnerPage.getByTestId('header-intimacy-button')).toBeVisible({ timeout: 20000 });
      expect(new URL(partnerPage.url()).pathname).toBe('/');
      await expect(partnerPage.getByTestId('pairing-reminder-banner')).toHaveCount(0);
    } finally {
      await partnerContext.close();
    }

    // Verify User A also sees the connected couple state when logging back in via UI.
    const userAContext = await browser.newContext();
    const userAPage = await userAContext.newPage();
    try {
      await loginUI(userAPage, userA.email, userA.password);
      await expect(userAPage.getByTestId('header-intimacy-button')).toBeVisible({ timeout: 15000 });
      await expect(userAPage.getByTestId('pairing-reminder-banner')).toHaveCount(0);
    } finally {
      await userAContext.close();
    }
  });
});

test.describe('Partner joining via pairing code and email-mismatch protection (UI E2E)', () => {
  test('two new users sign up via UI and pair using a Settings pairing code', async ({ browser }) => {
    const codeStamp = `${STAMP}-code`;
    const userC = {
      email: `code-c-${codeStamp}@twogether.app`,
      nickname: '小晨',
      password: 'Password123!',
    };
    const userD = {
      email: `code-d-${codeStamp}@twogether.app`,
      nickname: '小晴',
      password: 'Password123!',
    };

    // User C signs up via UI, opens Settings via the post-signup modal CTA, and generates a pairing code.
    const ctxC = await browser.newContext();
    const pageC = await ctxC.newPage();
    let generatedCode = '';
    try {
      await signUpViaUI(pageC, userC);
      await pageC.getByRole('button', { name: '使用配對碼配對' }).click();

      const [codeResp] = await Promise.all([
        pageC.waitForResponse((r) => r.url().includes('/api/couples/pairing-code') && r.request().method() === 'POST', { timeout: 15000 }),
        pageC.getByRole('button', { name: '生成配對碼' }).click(),
      ]);
      expect(codeResp.status()).toBe(200);

      // Read the 8-character code directly from the rendered UI rather than the raw API response.
      const codeBadge = pageC.locator('span.font-mono.text-lg').first();
      await expect(codeBadge).toBeVisible({ timeout: 10000 });
      generatedCode = (await codeBadge.textContent())?.trim() || '';
      expect(generatedCode).toMatch(/^[A-Z0-9]{8}$/);
    } finally {
      await ctxC.close();
    }

    // User D signs up via UI, navigates to Settings, enters User C's code, and pairs.
    const ctxD = await browser.newContext();
    const pageD = await ctxD.newPage();
    try {
      await signUpViaUI(pageD, userD);
      await pageD.getByRole('button', { name: '使用配對碼配對' }).click();

      await pageD.locator('#pairing-code-input').fill(generatedCode);
      const [acceptResp] = await Promise.all([
        pageD.waitForResponse((r) => r.url().includes('/api/pairing-requests/accept-code') && r.request().method() === 'POST', { timeout: 15000 }),
        pageD.getByRole('button', { name: '配對', exact: true }).click(),
      ]);
      expect(acceptResp.status()).toBe(200);

      // Toast should show the newly resolved partner nickname (not generic fallback).
      await expect(pageD.getByText(new RegExp(`已經與\\s*${userC.nickname}`)).first()).toBeVisible({ timeout: 10000 });
      await expect(pageD.getByTestId('header-intimacy-button')).toBeVisible({ timeout: 15000 });
    } finally {
      await ctxD.close();
    }
  });

  test('email-addressed invite rejects a different user signing up via UI', async ({ browser }) => {
    const guardStamp = `${STAMP}-guard`;
    const sender = {
      email: `guard-sender-${guardStamp}@twogether.app`,
      nickname: '邀請者小棠',
      password: 'Password123!',
    };
    const wrongUser = {
      email: `guard-wrong-${guardStamp}@twogether.app`,
      nickname: '路人甲',
      password: 'Password123!',
    };

    // Sender signs up via UI and sends an invite addressed to a specific email.
    const senderCtx = await browser.newContext();
    const senderPage = await senderCtx.newPage();
    let link = '';
    try {
      await signUpViaUI(senderPage, sender);
      const emailInput = senderPage.getByPlaceholder('partner@example.com');
      await expect(emailInput).toBeVisible({ timeout: 10000 });
      await emailInput.fill(`intended-${guardStamp}@twogether.app`);

      const [inviteResp] = await Promise.all([
        senderPage.waitForResponse((r) => r.url().includes('/api/pairing-requests') && r.request().method() === 'POST', { timeout: 15000 }),
        senderPage.getByRole('button', { name: /發送邀請連結/ }).click(),
      ]);
      expect(inviteResp.status()).toBe(201);

      const codeEl = senderPage.locator('code', { hasText: '/pairing/accept?token=' }).first();
      await expect(codeEl).toBeVisible({ timeout: 10000 });
      link = (await codeEl.textContent())?.trim() || '';
      expect(link).toContain('/pairing/accept?token=');
    } finally {
      await senderCtx.close();
    }

    // A different user opens that invite link and registers via UI with a non-matching email.
    const wrongCtx = await browser.newContext();
    const wrongPage = await wrongCtx.newPage();
    try {
      await wrongPage.addInitScript(() => {
        sessionStorage.setItem('tw_guest_tour_seen', '1');
      });
      const inviteUrl = new URL(link);
      await wrongPage.goto(`${inviteUrl.pathname}${inviteUrl.search}`);
      await expect(wrongPage.getByText(sender.nickname)).toBeVisible({ timeout: 15000 });

      await wrongPage.getByRole('button', { name: /接受邀請/ }).click();
      await expect(wrongPage.getByTestId('auth-modal')).toBeVisible({ timeout: 10000 });
      await wrongPage.getByRole('button', { name: '還沒帳號？立即註冊' }).click();

      await wrongPage.locator('#register-email').fill(wrongUser.email);
      await wrongPage.locator('#register-nickname').fill(wrongUser.nickname);
      await wrongPage.locator('#register-password').fill(wrongUser.password);
      await wrongPage.locator('#register-confirm-password').fill(wrongUser.password);

      const [badAccept] = await Promise.all([
        wrongPage.waitForResponse(
          (r) => r.url().includes('/api/pairing-requests/accept/') && r.request().method() === 'POST',
          { timeout: 20000 }
        ),
        wrongPage.getByTestId('auth-submit-button').click(),
      ]);
      expect(badAccept.status()).toBe(403);

      // UI surfaces the mismatch error and the user remains unpaired.
      await expect(wrongPage.getByText(/只有受邀請的用戶才能接受此邀請|接受邀請失敗/).first()).toBeVisible({ timeout: 10000 });
      await expect(wrongPage.getByTestId('header-intimacy-button')).toHaveCount(0);
    } finally {
      await wrongCtx.close();
    }
  });
});
