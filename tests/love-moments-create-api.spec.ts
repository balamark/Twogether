import { test, expect, request } from '@playwright/test';

// POST /api/love-moments against the real server + local test DB:
//  - the same client_id sent twice makes ONE record (the second answer is the
//    first record, marked deduped), so the client may safely retry a save
//  - another user can't claim someone else's client_id
//  - a field over its limit is rejected with VALIDATION_ERROR and a message
//    naming that field (it used to say only "驗證失敗")
//  - duration up to 150 and a script name up to 300 fit (migration 123); they
//    used to fail in the database with a bare 500

const API = 'http://localhost:8080/api';

async function registerToken(email: string): Promise<string> {
  const ctx = await request.newContext();
  const reg = await ctx.post(`${API}/auth/register`, {
    data: { email, nickname: email.split('@')[0], password: 'test123456' },
  });
  const token = reg.ok()
    ? (await reg.json()).token
    : (await (await ctx.post(`${API}/auth/login`, { data: { email, password: 'test123456' } })).json()).token;
  await ctx.dispose();
  return token;
}

const uuid = () => crypto.randomUUID();

test.describe('POST /love-moments', () => {
  test('the same client_id twice makes one record', async () => {
    const token = await registerToken(`lm-dedupe-${Date.now()}@example.com`);
    const ctx = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    try {
      const clientId = uuid();
      const payload = { client_id: clientId, moment_date: new Date().toISOString(), description: 'retry me', notes: '同一筆' };

      const first = await ctx.post(`${API}/love-moments`, { data: payload });
      expect(first.status(), await first.text()).toBe(201);
      expect((await first.json()).love_moment.id).toBe(clientId);

      const second = await ctx.post(`${API}/love-moments`, { data: payload });
      expect(second.status(), await second.text()).toBe(200);
      const body = await second.json();
      expect(body.deduped).toBe(true);
      expect(body.love_moment.id).toBe(clientId);
      expect(body.love_moment.description).toBe('retry me');

      const list = await (await ctx.get(`${API}/love-moments`)).json();
      expect(list.love_moments.filter((m: { id: string }) => m.id === clientId)).toHaveLength(1);
      expect(list.total).toBe(1);
    } finally {
      await ctx.dispose();
    }
  });

  test("another user's client_id is refused, not returned", async () => {
    const stamp = Date.now();
    const tokenA = await registerToken(`lm-own-a-${stamp}@example.com`);
    const tokenB = await registerToken(`lm-own-b-${stamp}@example.com`);
    const a = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokenA}` } });
    const b = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokenB}` } });
    try {
      const clientId = uuid();
      const made = await a.post(`${API}/love-moments`, {
        data: { client_id: clientId, moment_date: new Date().toISOString(), description: 'A 的記錄' },
      });
      expect(made.status()).toBe(201);

      const stolen = await b.post(`${API}/love-moments`, {
        data: { client_id: clientId, moment_date: new Date().toISOString(), description: 'B' },
      });
      expect(stolen.status()).toBe(409);
      const body = await stolen.json();
      expect(body.error_code).toBe('MOMENT_ID_CONFLICT');
      expect(JSON.stringify(body)).not.toContain('A 的記錄');
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  test('an over-long field names itself; long durations and script names fit', async () => {
    const token = await registerToken(`lm-limits-${Date.now()}@example.com`);
    const ctx = await request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    try {
      const tooLong = await ctx.post(`${API}/love-moments`, {
        data: { moment_date: new Date().toISOString(), description: '字'.repeat(2001) },
      });
      expect(tooLong.status()).toBe(400);
      const body = await tooLong.json();
      expect(body.error_code).toBe('VALIDATION_ERROR');
      expect(body.message).toContain('描述你們做了什麼');
      expect(body.message).toContain('2000');

      const longButOk = await ctx.post(`${API}/love-moments`, {
        data: {
          moment_date: new Date().toISOString(),
          description: '字'.repeat(2000),
          notes: '記'.repeat(2000),
          duration: '時'.repeat(150),
          roleplay_script: '劇'.repeat(300),
        },
      });
      expect(longButOk.status(), await longButOk.text()).toBe(201);

      const badId = await ctx.post(`${API}/love-moments`, {
        data: { client_id: 'not-a-uuid', moment_date: new Date().toISOString() },
      });
      expect(badId.status()).toBe(400);
      expect((await badId.json()).error_code).toBe('VALIDATION_ERROR');
    } finally {
      await ctx.dispose();
    }
  });
});
