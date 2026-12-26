import { test, expect } from '@playwright/test';
import {
  cadenceOn,
  fullTag,
  gaugeDays,
  gaugeNow,
  monthlyCadenceAverages,
  releaseOn,
  type GaugeInput,
} from '../src/utils/desireGauge';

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

test('a record resets it, and so does a manual reset (even on the same day)', () => {
  const input = base({ recordDates: ['2026-12-04', '2026-12-08'], resetDates: ['2026-12-08'] });
  const days = gaugeDays(input, '2026-12-03', '2026-12-09', '2026-12-10');
  expect(days.get('2026-12-04')).toMatchObject({ level: 0, reset: 'record', manualReset: false });
  expect(Math.round(days.get('2026-12-05')!.level * 100)).toBe(33);
  expect(days.get('2026-12-08')).toMatchObject({ level: 0, reset: 'record', manualReset: true });
  expect(Math.round(days.get('2026-12-09')!.level * 100)).toBe(33);
});

test('nothing before the day it was turned on', () => {
  const input = base({ startedOn: '2026-12-10', recordDates: ['2026-12-05'] });
  const days = gaugeDays(input, '2026-12-01', '2026-12-11', '2026-12-11');
  expect(days.has('2026-12-09')).toBe(false);
  expect(days.get('2026-12-10')?.reset).toBe('start');
  expect(releaseOn(input, '2026-12-09')).toBeNull();
});

test('future days stay at full water level across the calendar until reset', () => {
  const input = base({ recordDates: ['2026-12-17'] });
  const days = gaugeDays(input, '2026-12-17', '2026-12-25', '2026-12-19');
  expect(days.get('2026-12-19')).toMatchObject({ predicted: false, over: 0 });
  expect(days.get('2026-12-20')).toMatchObject({ predicted: true, level: 1, over: 0 });
  expect(days.get('2026-12-21')).toMatchObject({ predicted: true, level: 1, over: 1 });
  expect(days.get('2026-12-25')).toMatchObject({ predicted: true, level: 1, over: 5 });
  expect(fullTag(days.get('2026-12-21')!)).toContain('+1');
});

test('historical cadence changes preserve earlier days while updating later days', () => {
  const input = base({
    cadence: 5,
    startedOn: '2026-12-01',
    recordDates: ['2026-12-10'],
    cadenceHistory: [
      { effective_from: '2026-12-01', cadence_days: 3 },
      { effective_from: '2026-12-10', cadence_days: 5 },
    ],
  });
  expect(cadenceOn(input, '2026-12-03')).toBe(3);
  expect(cadenceOn(input, '2026-12-12')).toBe(5);

  const days = gaugeDays(input, '2026-12-01', '2026-12-15', '2026-12-15');
  // Early December uses the 3-day cadence active then: day 1=33%, day 2=67%, day 3=100%
  expect(Math.round(days.get('2026-12-02')!.level * 100)).toBe(33);
  expect(Math.round(days.get('2026-12-04')!.level * 100)).toBe(100);
  expect(days.get('2026-12-04')!.cadence).toBe(3);
  // After Dec 10 change to 5-day cadence: day 1=20%, day 2=40%, day 5=100%
  expect(Math.round(days.get('2026-12-11')!.level * 100)).toBe(20);
  expect(Math.round(days.get('2026-12-15')!.level * 100)).toBe(100);
  expect(days.get('2026-12-15')!.cadence).toBe(5);
});

test('monthlyCadenceAverages computes day-weighted monthly cadence trends', () => {
  const input = base({
    cadence: 5,
    startedOn: '2026-10-01',
    cadenceHistory: [
      { effective_from: '2026-10-01', cadence_days: 3 },
      { effective_from: '2026-11-16', cadence_days: 5 },
    ],
  });
  const months = monthlyCadenceAverages(input, '2026-12-26');
  expect(months).toEqual([
    { month: '2026-10', year: 2026, monthIndex: 10, avgCadence: 3, minCadence: 3, maxCadence: 3, activeDays: 31, deltaFromPrev: null },
    { month: '2026-11', year: 2026, monthIndex: 11, avgCadence: 4, minCadence: 3, maxCadence: 5, activeDays: 30, deltaFromPrev: 1 },
    { month: '2026-12', year: 2026, monthIndex: 12, avgCadence: 5, minCadence: 5, maxCadence: 5, activeDays: 26, deltaFromPrev: 1 },
  ]);
});

test('today summary says when it fills', () => {
  const now = gaugeNow(base({ recordDates: ['2026-12-17'] }), '2026-12-19');
  expect(now).toMatchObject({ since: 2, over: 0, fullOn: '2026-12-20', release: '2026-12-17' });
  expect(Math.round(now!.level * 100)).toBe(67);
  expect(gaugeNow(base({ startedOn: null }), '2026-12-19')).toBeNull();
});
