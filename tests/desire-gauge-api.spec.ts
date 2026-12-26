import { test, expect, request, APIRequestContext } from '@playwright/test';
import path from 'path';
import dotenv from 'dotenv';
import { Client } from 'pg';

// 想要指數 (desire gauge) over HTTP against the real server + local test DB:
//   off for everyone until an admin switches the couple on
//   → each partner saves their own settings (validated, with error codes)
//   → a manual reset's note is returned to its author only
//   → the hourly cron notifies the partner once per fill, and only with the
//     cron credential.
dotenv.config({ path: path.resolve(__dirname, '.env.test'), override: true });

const BACKEND_BASE = process.env.PLAYWRIGHT_BACKEND_BASE || 'http://localhost:8080';
const API = `${BACKEND_BASE}/api`;
const ADMIN_PW = process.env.ADMIN_PASSWORD || 'test-admin-pw';
const CRON_SECRET = 'test-cron-secret';

const STAMP = Date.now();
const A = { email: `gauge-a-${STAMP}@twogether.app`, nickname: '阿哲', password: 'test123456' };
const B = { email: `gauge-b-${STAMP}@twogether.app`, nickname: '小安', password: 'test123456' };

async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL not set; cannot run desire-gauge spec');
  const url = new URL(dbUrl);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error(`desire-gauge spec refusing to touch DB on host "${url.hostname}"`);
  }
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function register(user: typeof A): Promise<string> {
  const base = await request.newContext();
  try {
    const reg = await base.post(`${API}/auth/register`, { data: user });
    if (reg.ok()) return (await reg.json()).token;
    const login = await base.post(`${API}/auth/login`, { data: { email: user.email, password: user.password } });
    if (!login.ok()) throw new Error(`login failed: ${login.status()} ${await login.text()}`);
    return (await login.json()).token;
  } finally {
    await base.dispose();
  }
}

// Today in Asia/Taipei — the server's fallback zone when none is set.
function todayTaipei(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// A fixed-offset zone where it is currently around noon, so the cron's
// "daytime only" rule never makes this spec depend on when it runs.
function middayZone(): string {
  const offset = 12 - new Date().getUTCHours(); // -11 … +12
  if (offset === 0) return 'Etc/GMT';
  return offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
}

let a: APIRequestContext;
let b: APIRequestContext;
let admin: APIRequestContext;
let cron: APIRequestContext;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  const tokenA = await register(A);
  const tokenB = await register(B);
  a = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokenA}` } });
  b = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokenB}` } });
  admin = await request.newContext({ httpCredentials: { username: 'admin', password: ADMIN_PW } });
  cron = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${CRON_SECRET}` } });
  const code = (await (await a.post(`${API}/couples/pairing-code`, { data: {} })).json())?.code;
  if (!code) throw new Error('no pairing code');
  const join = await b.post(`${API}/couples`, { data: { pairing_code: code } });
  if (!join.ok()) throw new Error(`pairing failed: ${join.status()} ${await join.text()}`);
});

test.afterAll(async () => {
  await Promise.all([a, b, admin, cron].map((c) => c?.dispose()));
});

test('hidden until an admin switches the couple on', async () => {
  const get = await (await a.get(`${API}/desire-gauge`)).json();
  expect(get).toEqual({ success: true, available: false });

  const put = await a.put(`${API}/desire-gauge`, { data: { enabled: true } });
  expect(put.status()).toBe(403);
  expect((await put.json()).error_code).toBe('DESIRE_GAUGE_NOT_AVAILABLE');

  const missing = await admin.post(`${API}/admin/desire-gauge`, { data: { email: `nobody-${STAMP}@twogether.app`, enabled: true } });
  expect(missing.status()).toBe(404);

  const on = await admin.post(`${API}/admin/desire-gauge`, { data: { email: B.email.toUpperCase(), enabled: true } });
  expect(on.status(), await on.text()).toBe(200);
  const list = await (await admin.get(`${API}/admin/desire-gauge/couples`)).json();
  expect(list.couples.some((c: { user1_email: string; user2_email: string }) => [c.user1_email, c.user2_email].includes(A.email))).toBe(true);

  const after = await (await a.get(`${API}/desire-gauge`)).json();
  expect(after).toMatchObject({ available: true, paired: true, me: { enabled: false, color: 'sky', cadence_days: 3 }, partner: null });
});

test('settings are validated and only the owner changes them', async () => {
  const bad = [
    [{ cadence_days: 0 }, 'DESIRE_GAUGE_CADENCE_RANGE'],
    [{ cadence_days: 31 }, 'DESIRE_GAUGE_CADENCE_RANGE'],
    [{ color: 'pink' }, 'DESIRE_GAUGE_COLOR_INVALID'],
    [{ display_name: '一二三四五六七八九十十一十二' }, 'DESIRE_GAUGE_NAME_TOO_LONG'],
    [{ notify_message: 'x'.repeat(81) }, 'DESIRE_GAUGE_MESSAGE_TOO_LONG'],
  ] as const;
  for (const [data, code] of bad) {
    const res = await a.put(`${API}/desire-gauge`, { data });
    expect(res.status(), JSON.stringify(data)).toBe(400);
    expect((await res.json()).error_code).toBe(code);
  }

  const put = await a.put(`${API}/desire-gauge`, {
    data: { enabled: true, cadence_days: 3, display_name: 'Sperm level', color: 'berry', notify_message: '該幫忙清槍了 😏' },
  });
  expect(put.status(), await put.text()).toBe(200);
  const me = (await put.json()).me;
  expect(me).toMatchObject({ enabled: true, cadence_days: 3, display_name: 'Sperm level', color: 'berry', notify_message: '該幫忙清槍了 😏' });
  expect(me.started_on).toBe(todayTaipei());

  // B sees A's gauge (name, color, cadence) but not the message A wrote.
  const seen = (await (await b.get(`${API}/desire-gauge`)).json()).partner;
  expect(seen).toMatchObject({ enabled: true, cadence_days: 3, display_name: 'Sperm level', color: 'berry', nickname: A.nickname });
  expect(seen).not.toHaveProperty('notify_message');
  // …and B's own gauge is untouched.
  expect((await (await b.get(`${API}/desire-gauge`)).json()).me.enabled).toBe(false);
});

test('a manual reset note is private to its author', async () => {
  const today = todayTaipei();
  const future = await a.post(`${API}/desire-gauge/resets`, { data: { reset_date: '2999-01-01' } });
  expect((await future.json()).error_code).toBe('DESIRE_GAUGE_DATE_FUTURE');

  const offForB = await b.post(`${API}/desire-gauge/resets`, { data: {} });
  expect(offForB.status()).toBe(409);
  expect((await offForB.json()).error_code).toBe('DESIRE_GAUGE_OFF');

  const res = await a.post(`${API}/desire-gauge/resets`, { data: { note: '自己處理了' } });
  expect(res.status(), await res.text()).toBe(201);
  const reset = (await res.json()).reset;
  expect(reset).toMatchObject({ reset_date: today, note: '自己處理了' });

  const mine = (await (await a.get(`${API}/desire-gauge`)).json()).me.resets;
  expect(mine).toEqual([{ id: reset.id, reset_date: today, note: '自己處理了' }]);
  const theirs = (await (await b.get(`${API}/desire-gauge`)).json()).partner.resets;
  expect(theirs).toEqual([{ reset_date: today }]);

  // The partner can't delete it; the author can.
  expect((await b.delete(`${API}/desire-gauge/resets/${reset.id}`)).status()).toBe(404);
  expect((await a.delete(`${API}/desire-gauge/resets/${reset.id}`)).status()).toBe(200);
});

test('the cron tells the partner once per fill, and only with the cron credential', async () => {
  const anon = await request.newContext();
  expect((await anon.get(`${API}/internal/cron/desire-gauge`)).status()).toBe(401);
  // A user token is not a cron credential.
  expect((await a.get(`${API}/internal/cron/desire-gauge`)).status()).toBe(401);
  await anon.dispose();

  // A started 4 days ago with no records since → past 100% (cadence 3).
  await withDb(async (db) => {
    await db.query(
      `UPDATE desire_gauges SET started_on = CURRENT_DATE - 4, last_notified_release = NULL
        WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
      [A.email]
    );
    await db.query(`UPDATE users SET timezone = $2 WHERE email = $1`, [B.email, middayZone()]);
  });

  const inbox = async () => {
    const res = await b.get(`${API}/intimacy-requests/notifications?notification_type=desire_gauge_full&limit=50`);
    return ((await res.json()).notifications || []) as Array<{ title: string; content?: string; message?: string }>;
  };
  expect(await inbox()).toHaveLength(0);

  const run1 = await cron.get(`${API}/internal/cron/desire-gauge`);
  expect(run1.status(), await run1.text()).toBe(200);
  expect((await run1.json()).notified).toBeGreaterThanOrEqual(1);
  const after1 = await inbox();
  expect(after1).toHaveLength(1);
  expect(after1[0].title).toBe(`💧 ${A.nickname}的Sperm level滿了`);
  expect(JSON.stringify(after1[0])).toContain('該幫忙清槍了 😏');

  // Same fill → no second message.
  expect((await cron.get(`${API}/internal/cron/desire-gauge`)).status()).toBe(200);
  expect(await inbox()).toHaveLength(1);

  // A record today starts a new fill at 0%, so still nothing new.
  const moment = await b.post(`${API}/love-moments`, { data: { moment_date: new Date().toISOString(), description: 'gauge reset' } });
  expect(moment.status(), await moment.text()).toBe(201);
  await cron.get(`${API}/internal/cron/desire-gauge`);
  expect(await inbox()).toHaveLength(1);
});

test('toggling off and on preserves started_on, old resets, and cadence history', async () => {
  const today = todayTaipei();
  // Simulate an older gauge with a 500-day-old manual reset and an earlier cadence.
  await withDb(async (db) => {
    const uid = (await db.query(`SELECT id FROM users WHERE email = $1`, [A.email])).rows[0].id;
    await db.query(`UPDATE desire_gauges SET started_on = '2025-01-10', cadence_days = 3 WHERE user_id = $1`, [uid]);
    await db.query(`DELETE FROM desire_gauge_cadence_history WHERE user_id = $1`, [uid]);
    await db.query(
      `INSERT INTO desire_gauge_cadence_history (user_id, effective_from, cadence_days)
       VALUES ($1, '2025-01-10', 3)`,
      [uid]
    );
    await db.query(
      `INSERT INTO desire_gauge_resets (user_id, reset_date, note)
       VALUES ($1, '2025-02-01', '去年的私密原因')`,
      [uid]
    );
  });

  // Change cadence today (3 -> 5): should preserve 2025-01-10=3 and record today=5.
  const upd = await a.put(`${API}/desire-gauge`, { data: { cadence_days: 5 } });
  expect(upd.status(), await upd.text()).toBe(200);
  const updMe = (await upd.json()).me;
  expect(updMe.started_on).toBe('2025-01-10');
  expect(updMe.cadence_history).toEqual([
    { effective_from: '2025-01-10', cadence_days: 3 },
    { effective_from: today, cadence_days: 5 },
  ]);

  // Turn OFF: partner stops seeing it, but DB history is preserved.
  expect((await a.put(`${API}/desire-gauge`, { data: { enabled: false } })).status()).toBe(200);
  expect((await (await b.get(`${API}/desire-gauge`)).json()).partner).toBeNull();

  // Turn BACK ON: started_on is NOT overwritten to today, and >400d reset + cadence_history return intact.
  const reOn = await a.put(`${API}/desire-gauge`, { data: { enabled: true } });
  expect(reOn.status(), await reOn.text()).toBe(200);
  expect((await reOn.json()).me.started_on).toBe('2025-01-10');

  const aState = (await (await a.get(`${API}/desire-gauge`)).json()).me;
  expect(aState.started_on).toBe('2025-01-10');
  expect(aState.resets.some((r: { reset_date: string; note: string | null }) => r.reset_date === '2025-02-01' && r.note === '去年的私密原因')).toBe(true);
  expect(aState.cadence_history).toEqual([
    { effective_from: '2025-01-10', cadence_days: 3 },
    { effective_from: today, cadence_days: 5 },
  ]);

  // Partner sees cadence_history and reset date, never the private note.
  const bPartner = (await (await b.get(`${API}/desire-gauge`)).json()).partner;
  expect(bPartner.started_on).toBe('2025-01-10');
  expect(bPartner.cadence_history).toEqual([
    { effective_from: '2025-01-10', cadence_days: 3 },
    { effective_from: today, cadence_days: 5 },
  ]);
  expect(bPartner.resets.some((r: { reset_date: string }) => r.reset_date === '2025-02-01')).toBe(true);
  expect(JSON.stringify(bPartner)).not.toContain('去年的私密原因');
});

test('switching the couple off hides it again', async () => {
  const off = await admin.post(`${API}/admin/desire-gauge`, { data: { email: A.email, enabled: false } });
  expect(off.status()).toBe(200);
  expect(await (await a.get(`${API}/desire-gauge`)).json()).toEqual({ success: true, available: false });
  expect(await (await b.get(`${API}/desire-gauge`)).json()).toEqual({ success: true, available: false });
});
