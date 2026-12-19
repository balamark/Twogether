import { test, expect, request, type Page } from '@playwright/test';
import path from 'path';
import dotenv from 'dotenv';
import { Client } from 'pg';

// 想要指數 in the real app: the partner sees the water level on the calendar
// (67% on day 2 of a 3-day cadence, tomorrow projected full), and the owner
// finds it under 設定 → 親密與身體 in the regrouped settings page.
dotenv.config({ path: path.resolve(__dirname, '.env.test'), override: true });

const BACKEND_BASE = process.env.PLAYWRIGHT_BACKEND_BASE || 'http://localhost:8080';
const API = `${BACKEND_BASE}/api`;
const ADMIN_PW = process.env.ADMIN_PASSWORD || 'test-admin-pw';
const SHOTS = process.env.GAUGE_SHOTS_DIR; // optional: save screenshots for review

const STAMP = Date.now();
const A = { email: `gauge-ui-a-${STAMP}@twogether.app`, nickname: '阿哲', password: 'test123456' };
const B = { email: `gauge-ui-b-${STAMP}@twogether.app`, nickname: '小安', password: 'test123456' };

test.use({ timezoneId: 'Asia/Taipei' });

function ymdTaipei(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL not set; cannot run desire-gauge-ui spec');
  const url = new URL(dbUrl);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error(`refusing to touch DB on host "${url.hostname}"`);
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

type Session = { token: string; user: { id: string; email: string; nickname: string } };
const sessions: Record<'a' | 'b', Session> = {} as Record<'a' | 'b', Session>;

async function register(user: typeof A): Promise<Session> {
  const ctx = await request.newContext();
  try {
    const reg = await ctx.post(`${API}/auth/register`, { data: user });
    const body = reg.ok() ? await reg.json() : await (await ctx.post(`${API}/auth/login`, { data: user })).json();
    return { token: body.token, user: body.user };
  } finally {
    await ctx.dispose();
  }
}

async function signIn(page: Page, s: Session, view: string) {
  await page.addInitScript(({ token, user, view }) => {
    const stored = { id: user.id, email: user.email, nickname: user.nickname, createdAt: new Date().toISOString() };
    localStorage.setItem('authToken', token);
    localStorage.setItem('authUser', JSON.stringify(stored));
    localStorage.setItem('authState', JSON.stringify({ user: stored, isAuthenticated: true, partnerConnected: true }));
    localStorage.setItem('pairingPromptDismissed', 'true');
    localStorage.setItem('tw:lastView', view);
  }, { token: s.token, user: s.user, view });
}

test.beforeAll(async () => {
  sessions.a = await register(A);
  sessions.b = await register(B);
  const a = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${sessions.a.token}` } });
  const b = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${sessions.b.token}` } });
  const admin = await request.newContext({ httpCredentials: { username: 'admin', password: ADMIN_PW } });
  try {
    const code = (await (await a.post(`${API}/couples/pairing-code`, { data: {} })).json()).code;
    expect((await b.post(`${API}/couples`, { data: { pairing_code: code } })).ok()).toBe(true);
    expect((await admin.post(`${API}/admin/desire-gauge`, { data: { email: A.email, enabled: true } })).ok()).toBe(true);
    expect((await a.put(`${API}/desire-gauge`, { data: { enabled: true, cadence_days: 3 } })).ok()).toBe(true);
    // Last record two days ago (noon Taipei) → today is day 2 of 3 = 67%.
    const moment = await b.post(`${API}/love-moments`, { data: { moment_date: `${ymdTaipei(-2)}T04:00:00Z`, description: 'gauge ui' } });
    expect(moment.status(), await moment.text()).toBe(201);
  } finally {
    await Promise.all([a.dispose(), b.dispose(), admin.dispose()]);
  }
  await withDb((db) => db.query(
    `UPDATE desire_gauges SET started_on = CURRENT_DATE - 6 WHERE user_id = $1`, [sessions.a.user.id],
  ));
});

test('the partner sees the water level on the calendar', async ({ page }) => {
  await signIn(page, sessions.b, 'record');
  await page.goto('/');

  const card = page.getByTestId('desire-gauge-card');
  await expect(card).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('desire-gauge-title')).toContainText(`${A.nickname}的想要指數`);
  await expect(page.getByTestId('desire-gauge-pct')).toHaveText('67%');
  await expect(page.getByTestId('desire-gauge-status')).toContainText(/明天/);

  const today = page.locator(`[data-date="${ymdTaipei(0)}"]`).first();
  await expect(today).toHaveAttribute('data-gauge-level', '67');
  await expect(page.locator(`[data-date="${ymdTaipei(1)}"]`).first()).toHaveAttribute('data-gauge-state', 'predicted');
  await expect(page.getByTestId('gauge-legend')).toBeVisible();
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'gauge-calendar-partner.png'), fullPage: true });

  // The day card spells it out in words.
  await today.click();
  await expect(page.getByTestId('day-desire-gauge')).toContainText('67%');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'gauge-daycard.png') });
});

test('the owner finds it in the regrouped settings and can recolor it', async ({ page }) => {
  await signIn(page, sessions.a, 'settings');
  await page.goto('/');

  await expect(page.getByTestId('settings-group-nav')).toBeVisible({ timeout: 20000 });
  for (const id of ['account', 'notifications', 'intimacy', 'relationship', 'preferences']) {
    await expect(page.getByTestId(`settings-group-${id}`)).toBeAttached();
  }
  const gaugeCard = page.getByTestId('settings-group-intimacy').getByTestId('settings-desire-gauge');
  await expect(gaugeCard).toBeVisible();
  await expect(page.getByTestId('desire-gauge-toggle')).toBeChecked();

  await page.getByTestId('desire-gauge-color-coral').click();
  await expect(page.getByTestId('desire-gauge-color-coral')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('desire-gauge-message-1').check();
  await expect(page.getByTestId('desire-gauge-preview')).toContainText('該幫忙清槍了');

  const ctx = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${sessions.a.token}` } });
  await expect.poll(async () => (await (await ctx.get(`${API}/desire-gauge`)).json()).me.color).toBe('coral');
  await expect.poll(async () => (await (await ctx.get(`${API}/desire-gauge`)).json()).me.notify_message).toBe('該幫忙清槍了 😏');
  await ctx.dispose();
  if (SHOTS) {
    await gaugeCard.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, 'gauge-settings.png'), fullPage: true });
  }
});
