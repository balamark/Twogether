import { test, expect, request, type Page } from '@playwright/test';
import { seedAuth } from './helpers/closure';

// 手機推播 (Web Push) against the live backend. The test server sets a
// throwaway VAPID pair (playwright.config.ts), so routes/push.js is configured.
// No push is actually delivered: the endpoints below are fake, and nothing
// here calls /push/test (that would reach Google's push service).

const BACKEND_BASE = process.env.PLAYWRIGHT_BACKEND_BASE || 'http://localhost:8080';
const API = `${BACKEND_BASE}/api`;

const fakeSub = (id: string, host = 'fcm.googleapis.com') => ({
  endpoint: `https://${host}/fcm/send/e2e-${id}`,
  keys: { p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', auth: 'tBHItJI5svbpez7KI4CCXg' },
});

async function register(label: string) {
  const ctx = await request.newContext();
  const email = `push-e2e-${label}-${Date.now()}@example.com`;
  const reg = await ctx.post(`${API}/auth/register`, { data: { email, nickname: '推播測試', password: 'test123456' } });
  const token = (await reg.json()).token as string;
  return { ctx, auth: { Authorization: `Bearer ${token}` } };
}

test.describe('手機推播 — API', () => {
  test('status → subscribe → list → idempotent re-subscribe → unsubscribe', async () => {
    const { ctx, auth } = await register('flow');

    const before = await (await ctx.get(`${API}/push/status`, { headers: auth })).json();
    expect(before.configured).toBe(true);
    expect(before.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect(before.devices).toEqual([]);

    const sub = fakeSub(`${Date.now()}`);
    const res = await ctx.post(`${API}/push/subscribe`, { headers: auth, data: { subscription: sub, platform: 'ios' } });
    expect(res.status()).toBe(200);
    // Same endpoint again (the app re-syncs on every login) stays one device.
    await ctx.post(`${API}/push/subscribe`, { headers: auth, data: { subscription: sub, platform: 'ios' } });

    const listed = await (await ctx.get(`${API}/push/status`, { headers: auth })).json();
    expect(listed.devices).toHaveLength(1);
    expect(listed.devices[0]).toMatchObject({ endpoint: sub.endpoint, platform: 'ios' });

    const off = await ctx.post(`${API}/push/unsubscribe`, { headers: auth, data: { id: listed.devices[0].id } });
    expect(off.status()).toBe(200);
    const after = await (await ctx.get(`${API}/push/status`, { headers: auth })).json();
    expect(after.devices).toEqual([]);
    await ctx.dispose();
  });

  test('a device moves to whoever subscribes it last (shared phone)', async () => {
    const a = await register('a');
    const b = await register('b');
    const sub = fakeSub(`shared-${Date.now()}`);
    await a.ctx.post(`${API}/push/subscribe`, { headers: a.auth, data: { subscription: sub } });
    await b.ctx.post(`${API}/push/subscribe`, { headers: b.auth, data: { subscription: sub } });
    const aStatus = await (await a.ctx.get(`${API}/push/status`, { headers: a.auth })).json();
    const bStatus = await (await b.ctx.get(`${API}/push/status`, { headers: b.auth })).json();
    expect(aStatus.devices).toEqual([]);
    expect(bStatus.devices).toHaveLength(1);
    await a.ctx.dispose();
    await b.ctx.dispose();
  });

  test('rejects malformed subscriptions and non-push hosts with specific error codes', async () => {
    const { ctx, auth } = await register('bad');

    const garbage = await ctx.post(`${API}/push/subscribe`, { headers: auth, data: { subscription: { endpoint: 'nope' } } });
    expect(garbage.status()).toBe(400);
    expect((await garbage.json()).error_code).toBe('PUSH_INVALID_SUBSCRIPTION');

    // The server only ever POSTs to real browser push services (no SSRF).
    const evil = await ctx.post(`${API}/push/subscribe`, { headers: auth, data: { subscription: fakeSub('x', 'internal.example.com') } });
    expect(evil.status()).toBe(400);
    expect((await evil.json()).error_code).toBe('PUSH_UNSUPPORTED_SERVICE');

    const httpOnly = await ctx.post(`${API}/push/subscribe`, {
      headers: auth,
      data: { subscription: { ...fakeSub('y'), endpoint: 'http://fcm.googleapis.com/fcm/send/y' } },
    });
    expect(httpOnly.status()).toBe(400);

    const noAuth = await ctx.post(`${API}/push/subscribe`, { data: { subscription: fakeSub('z') } });
    expect(noAuth.status()).toBe(401);
    await ctx.dispose();
  });

  test('serves the manifest and service worker from the site root', async () => {
    const ctx = await request.newContext();
    const manifest = await ctx.get('http://localhost:5174/manifest.webmanifest');
    expect(manifest.status()).toBe(200);
    const m = await manifest.json();
    expect(m.display).toBe('standalone');
    expect(m.icons.some((i: { sizes: string }) => i.sizes === '512x512')).toBe(true);
    const sw = await ctx.get('http://localhost:5174/sw.js');
    expect(sw.status()).toBe(200);
    expect(await sw.text()).toContain("addEventListener('push'");
    await ctx.dispose();
  });
});

test.describe('手機推播 — Settings card', () => {
  test('a guest sees the sign-up gate and nothing reaches /api/push', async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem('tw_guest_tour_seen', '1'));
    const pushCalls: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/api/push')) pushCalls.push(r.url()); });
    await page.goto('/');
    await page.getByTestId('guest-menu-toggle').click();
    await page.getByTestId('user-menu-settings').click();
    await expect(page.getByTestId('settings-push')).toBeVisible();
    await expect(page.getByTestId('push-guest-gate')).toBeVisible();
    expect(pushCalls).toEqual([]);
  });
});

// Signed-in card states, with the API mocked (seedAuth) so the device
// environment is the only variable.
const STATUS = { success: true, configured: true, publicKey: 'BBTbKncrTyAnT7OFT991zyrpuB8czRlT6Pa8juohUi6h330U3L4SvtXMA6i8C4QALm3m6EqRq294M2LnFAnpAcE', devices: [] as unknown[] };

async function openSettings(page: Page) {
  await page.route('**/api/push/status', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(STATUS) }));
  await page.goto('/');
  await page.getByTestId('user-menu-toggle').click();
  await page.getByTestId('user-menu-settings').click();
  await expect(page.getByTestId('settings-push')).toBeVisible();
}

const IOS17 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const IOS15 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.7 Mobile/15E148 Safari/604.1';

test.describe('手機推播 — iOS before 16.4', () => {
  test.use({ userAgent: IOS15 });
  test('says which iOS version is needed', async ({ page }) => {
    await seedAuth(page);
    await openSettings(page);
    await expect(page.getByTestId('push-ios-too-old')).toContainText('16.4');
  });
});

test.describe('手機推播 — iPhone Safari tab', () => {
  test.use({ userAgent: IOS17 });
  test('explains 加入主畫面 instead of offering a button that cannot work', async ({ page }) => {
    await seedAuth(page);
    await openSettings(page);
    await expect(page.getByTestId('push-ios-install')).toContainText('加入主畫面');
    await expect(page.getByTestId('push-enable')).toHaveCount(0);
  });
});

test.describe('手機推播 — LINE in-app browser', () => {
  test.use({ userAgent: `${IOS17} Line/14.3.0` });
  test('asks to open in Safari first', async ({ page }) => {
    await seedAuth(page);
    await openSettings(page);
    await expect(page.getByTestId('push-in-app-browser')).toContainText('Safari');
  });
});

test.describe('手機推播 — supported browser', () => {
  test('開啟推播 asks permission, subscribes and registers this device', async ({ page }) => {
    await seedAuth(page);
    // Headless Chromium has no real push service: stand in for the browser's
    // permission prompt and PushManager so the card's own flow is what runs.
    await page.addInitScript(() => {
      const endpoint = 'https://fcm.googleapis.com/fcm/send/ui-test';
      let subscribed = false;
      const sub = {
        endpoint,
        options: {},
        toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
        unsubscribe: async () => { subscribed = false; return true; },
      };
      Object.defineProperty(Notification, 'permission', { get: () => (subscribed ? 'granted' : 'default') });
      Notification.requestPermission = async () => 'granted';
      PushManager.prototype.getSubscription = async function () { return subscribed ? sub : null; } as never;
      PushManager.prototype.subscribe = async function () { subscribed = true; return sub; } as never;
    });
    let posted: Record<string, unknown> | null = null;
    await page.route('**/api/push/subscribe', async (route) => {
      posted = route.request().postDataJSON();
      STATUS.devices = [{ id: 'd1', endpoint: 'https://fcm.googleapis.com/fcm/send/ui-test', platform: 'android', createdAt: new Date().toISOString(), lastSuccessAt: null }];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });
    await openSettings(page);
    await page.getByTestId('push-enable').click();
    await expect(page.getByTestId('push-on')).toBeVisible();
    expect(posted).toMatchObject({ platform: 'android', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/ui-test' } });
    STATUS.devices = [];
  });
});
