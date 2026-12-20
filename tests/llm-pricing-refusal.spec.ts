import { test, expect } from '@playwright/test';

// Regression guards for the Haiku 4.5 → Haiku 5.5 move.
//
// - Cost logging: an unknown model id makes estimateCostUSD return null and the
//   admin cost dashboard silently goes blank, and Haiku 5.5 has two rate cards.
// - Refusals: Haiku 5.5's safety classifiers can decline (stop_reason
//   "refusal") with no server-side fallback. That must reach the user as a
//   specific AI_REFUSED 422, not each route's generic "請稍後再試" 500.
//
// Pure helpers only: no API key, no database.
/* eslint-disable @typescript-eslint/no-require-imports */
const provider = require('../services/llm/claudeProvider.js');
const { requestContext } = require('../middleware/request-context');
const { aiRefusalMiddleware } = require('../middleware/aiRefusal');
const { AiRefusalError, AI_REFUSED, AI_REFUSED_MESSAGE } = require('../lib/aiRefusal');
const enDict = require('../lib/i18n/serverMessages.en.json');

const usage = (input: number, output: number, cacheW = 0, cacheR = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_creation_input_tokens: cacheW,
  cache_read_input_tokens: cacheR,
});

test.describe('estimateCostUSD', () => {
  test('prices Haiku 5.5 on its short-prompt rate card', () => {
    // 3K in, 600 out, 2K cache write, 10K cache read.
    const cost = provider.estimateCostUSD('claude-haiku-5-5', usage(3000, 600, 2000, 10000));
    const expected = (3000 * 0.1 + 600 * 0.5 + 2000 * 0.125 + 10000 * 0.01) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
  });

  test('switches Haiku 5.5 to the long rate card above 100K prompt tokens', () => {
    // Cache reads count toward prompt length: 20K + 90K > 100K.
    const cost = provider.estimateCostUSD('claude-haiku-5-5', usage(20000, 1000, 0, 90000));
    const expected = (20000 * 0.5 + 1000 * 2.5 + 90000 * 0.05) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
  });

  test('prices dated ids as their alias and keeps Haiku 4.5 rows', () => {
    const dated = provider.estimateCostUSD('claude-haiku-4-5-20251001', usage(1000, 1000));
    expect(dated).toBeCloseTo((1000 * 1 + 1000 * 5) / 1_000_000, 12);
  });

  test('knows the current Sonnet / Opus rates', () => {
    expect(provider.estimateCostUSD('claude-sonnet-5-5', usage(1_000_000, 0))).toBeCloseTo(2, 9);
    expect(provider.estimateCostUSD('claude-opus-5-5', usage(0, 1_000_000))).toBeCloseTo(20, 9);
    // Was mispriced at $15/$75 before.
    expect(provider.estimateCostUSD('claude-opus-4-7', usage(1_000_000, 0))).toBeCloseTo(5, 9);
  });

  test('returns null for unknown models instead of guessing', () => {
    expect(provider.estimateCostUSD('not-a-model', usage(1, 1))).toBeNull();
  });
});

// Runs fn inside a real request context, as server.js does for every request.
function inRequest<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    requestContext({ get: () => undefined }, { set: () => {} }, () => {
      try { resolve(fn()); } catch (e) { reject(e); }
    });
  });
}

function fakeRes() {
  const res = {
    statusCode: 200,
    sent: null as unknown,
    status(code: number) { res.statusCode = code; return res; },
    json(body: unknown) { res.sent = body; return res; },
  };
  return res;
}

test.describe('refusal handling', () => {
  test('assertNotRefused passes normal responses through', () => {
    const ok = { stop_reason: 'tool_use', content: [] };
    expect(provider.assertNotRefused(ok, {})).toBe(ok);
  });

  test('a refusal becomes an AI_REFUSED 422 instead of the route 500', async () => {
    const res = fakeRes();
    await inRequest(() => {
      aiRefusalMiddleware({ originalUrl: '/api/events/icebreaker' }, res, () => {});
      // What the provider sees from the API on a classifier decline.
      expect(() => provider.assertNotRefused(
        {
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'general_harms' },
          model: 'claude-haiku-5-5',
          content: [],
          usage: { input_tokens: 10 },
        },
        { model: 'claude-haiku-5-5', tool_choice: { type: 'tool', name: 'emit_icebreaker' } }
      )).toThrow(AiRefusalError);
      // The route's generic catch block.
      res.status(500).json({ success: false, message: 'AI 解析失敗，請稍後再試' });
    });
    expect(res.statusCode).toBe(422);
    expect(res.sent).toEqual({ success: false, message: AI_REFUSED_MESSAGE, error_code: AI_REFUSED });
  });

  test('responses the route handled itself are left alone', async () => {
    const res = fakeRes();
    await inRequest(() => {
      aiRefusalMiddleware({ originalUrl: '/api/guest-ai' }, res, () => {});
      try {
        provider.assertNotRefused({ stop_reason: 'refusal', content: [] }, {});
      } catch { /* route falls back to an on-device answer */ }
      res.json({ success: true, fallback: true });
    });
    expect(res.statusCode).toBe(200);
    expect(res.sent).toEqual({ success: true, fallback: true });
  });

  test('an unrelated 500 without a refusal keeps its own message', async () => {
    const res = fakeRes();
    await inRequest(() => {
      aiRefusalMiddleware({ originalUrl: '/api/events/icebreaker' }, res, () => {});
      res.status(500).json({ success: false, message: 'AI 解析失敗，請稍後再試' });
    });
    expect(res.statusCode).toBe(500);
    expect((res.sent as { message: string }).message).toBe('AI 解析失敗，請稍後再試');
  });

  test('the refusal message ships in English too', () => {
    expect(enDict.exact[AI_REFUSED_MESSAGE]).toBeTruthy();
  });
});
