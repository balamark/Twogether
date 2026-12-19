import { test, expect } from '@playwright/test';
import { gaugeDays, gaugeNow, releaseOn, fullTag, type GaugeInput } from '../src/utils/desireGauge';

// Pure unit coverage for the 想要指數 water level (src/utils/desireGauge.ts).
// No browser or server needed. Cadence 3 → 33% / 67% / 100% on days 1–3.

const base = (over: Partial<GaugeInput> = {}): GaugeInput => ({
  cadence: 3,
  startedOn: '2026-12-01',
  recordDates: [],
  resetDates: [],
  ...over,
});

test('fills linearly from the release day and caps at 100%', () => {
  const days = gaugeDays(base(), '2026-12-01', '2026-12-06', '2026-12-10');
  expect([...days.values()].map((d) => Math.round(d.level * 100))).toEqual([0, 33, 67, 100, 100, 100]);
  expect(days.get('2026-12-01')?.reset).toBe('start');
  expect(days.get('2026-12-05')?.over).toBe(1);
  expect(fullTag(days.get('2026-12-05')!)).toContain('+1');
});

test('a record resets it, and so does a manual reset', () => {
  const input = base({ recordDates: ['2026-12-04'], resetDates: ['2026-12-08'] });
  const days = gaugeDays(input, '2026-12-03', '2026-12-09', '2026-12-10');
  expect(days.get('2026-12-04')).toMatchObject({ level: 0, reset: 'record' });
  expect(Math.round(days.get('2026-12-05')!.level * 100)).toBe(33);
  expect(days.get('2026-12-08')).toMatchObject({ level: 0, reset: 'manual' });
  expect(Math.round(days.get('2026-12-09')!.level * 100)).toBe(33);
});

test('nothing before the day it was turned on', () => {
  const input = base({ startedOn: '2026-12-10', recordDates: ['2026-12-05'] });
  const days = gaugeDays(input, '2026-12-01', '2026-12-11', '2026-12-11');
  expect(days.has('2026-12-09')).toBe(false);
  expect(days.get('2026-12-10')?.reset).toBe('start');
  expect(releaseOn(input, '2026-12-09')).toBeNull();
});

test('future days are projected up to the first full day only', () => {
  const input = base({ recordDates: ['2026-12-17'] });
  const days = gaugeDays(input, '2026-12-17', '2026-12-31', '2026-12-19');
  expect(days.get('2026-12-19')).toMatchObject({ predicted: false });
  expect(days.get('2026-12-20')).toMatchObject({ predicted: true, level: 1 });
  expect(days.has('2026-12-21')).toBe(false);
});

test('today summary says when it fills', () => {
  const now = gaugeNow(base({ recordDates: ['2026-12-17'] }), '2026-12-19');
  expect(now).toMatchObject({ since: 2, over: 0, fullOn: '2026-12-20', release: '2026-12-17' });
  expect(Math.round(now!.level * 100)).toBe(67);
  expect(gaugeNow(base({ startedOn: null }), '2026-12-19')).toBeNull();
});
