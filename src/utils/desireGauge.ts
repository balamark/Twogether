import { tr } from '../i18n/tr';
import { addDays, daysBetween } from './cycle';

// 想要指數 (desire gauge) — a per-person meter that fills from 0% to 100% over
// the cadence the person set ("每 N 天想要一次"), drawn as a rising water level
// on the shared calendar. Server mirror: lib/desireGauge.js — keep in step.
//
//   release day = latest of (any record day, the person's manual resets,
//                 the day they turned it on)
//   level(day)  = min((day - release) / cadence, 1)
//
// All date math is on YYYY-MM-DD strings (see utils/cycle.ts).

export type GaugeColor = 'sky' | 'rosewood' | 'berry' | 'coral' | 'wine' | 'fuchsia';

export interface GaugePalette {
  label: string;
  /** Lightest → darkest steps of the fill; `full` is the 100% day. */
  l1: string;
  l2: string;
  l3: string;
  l4: string;
  full: string;
  /** Card background tint and the readable text color on light backgrounds. */
  soft: string;
  text: string;
}

// Keys are stored in desire_gauges.color (CHECK constraint, migration 125).
export const GAUGE_PALETTES: Record<GaugeColor, GaugePalette> = {
  sky: { label: tr('水藍', 'Sky blue'), l1: '#E0F2FE', l2: '#BAE6FD', l3: '#38BDF8', l4: '#0284C7', full: '#0369A1', soft: '#F0F9FF', text: '#0369A1' },
  rosewood: { label: tr('玫瑰木', 'Rosewood'), l1: '#F5E6E2', l2: '#EBCFC8', l3: '#D4938A', l4: '#B86E64', full: '#7A3B31', soft: '#FBF3F0', text: '#955548' },
  berry: { label: tr('莓果紅', 'Berry red'), l1: '#FFF1F3', l2: '#FECDD6', l3: '#FB7185', l4: '#F43F5E', full: '#BE1E3C', soft: '#FFF5F7', text: '#BE1E3C' },
  coral: { label: tr('珊瑚橘紅', 'Coral'), l1: '#FFEDE5', l2: '#FED2C0', l3: '#FB9A7A', l4: '#F2674A', full: '#C2410C', soft: '#FFF6F1', text: '#C2410C' },
  wine: { label: tr('酒紅', 'Wine'), l1: '#FBE7EE', l2: '#F3C1D1', l3: '#D9688E', l4: '#B0305E', full: '#6B0F2A', soft: '#FCF3F6', text: '#8E1B43' },
  fuchsia: { label: tr('桃紅', 'Fuchsia'), l1: '#FDF0FB', l2: '#F8CDEE', l3: '#EC6AC8', l4: '#DB2777', full: '#9D174D', soft: '#FDF4FA', text: '#9D174D' },
};
export const GAUGE_COLORS = Object.keys(GAUGE_PALETTES) as GaugeColor[];
export const DEFAULT_GAUGE_COLOR: GaugeColor = 'sky';

export function paletteOf(color: string | null | undefined): GaugePalette {
  return GAUGE_PALETTES[(color as GaugeColor)] ?? GAUGE_PALETTES[DEFAULT_GAUGE_COLOR];
}

export const GAUGE_NAME_MAX = 12;
export const GAUGE_MESSAGE_MAX = 80;
export const GAUGE_NOTE_MAX = 200;
export const GAUGE_CADENCE_MIN = 1;
export const GAUGE_CADENCE_MAX = 30;
export const DEFAULT_GAUGE_CADENCE = 3;

/** Shown when the person hasn't named it (display_name is null). */
export const DEFAULT_GAUGE_NAME = tr('想要指數', 'Desire gauge');

/** Quick picks for the name. Stored verbatim — the person's own words. */
export const GAUGE_NAME_PRESETS: string[] = [
  tr('想要指數', 'Desire gauge'),
  tr('蓄力值', 'Charge level'),
  tr('精蟲指數', 'Sperm level'),
  tr('Sperm level', '想要指數'),
];

/** Quick picks for the line the partner gets at 100% (null → the default). */
export function gaugeMessagePresets(name: string): string[] {
  return [
    defaultGaugeMessage(name),
    tr('該幫忙清槍了 😏', 'Time to help me empty the tank 😏'),
    tr('我已經蓄力滿滿，今晚有空嗎？😉', 'I\'m fully charged. Free tonight? 😉'),
    tr('電量全滿，等你來放電 🔋', 'Battery full, waiting for you to drain it 🔋'),
  ];
}

export function defaultGaugeMessage(name: string): string {
  return tr(`${name}到達 100% 了 💧`, `${name} has reached 100% 💧`);
}

export function gaugeNameOf(settings: { display_name?: string | null } | null | undefined): string {
  return (settings?.display_name || '').trim() || DEFAULT_GAUGE_NAME;
}

// ── API shapes (routes/desire-gauge.js) ──────────────────────────────────────
export interface GaugeSettings {
  enabled: boolean;
  cadence_days: number;
  display_name: string | null;
  color: GaugeColor;
  started_on: string | null;
}

export interface MyGauge extends GaugeSettings {
  notify_message: string | null;
  resets: { id: string; reset_date: string; note: string | null }[];
}

export interface PartnerGauge extends GaugeSettings {
  nickname: string | null;
  /** Dates only — the partner's reasons are never sent to you. */
  resets: { reset_date: string }[];
}

export interface DesireGaugeState {
  available: boolean;
  paired?: boolean;
  me?: MyGauge;
  partner?: PartnerGauge | null;
}

// ── The math ─────────────────────────────────────────────────────────────────
export interface GaugeDay {
  /** 0–1. */
  level: number;
  /** Days past 100% (0 until full). */
  over: number;
  /** A future day, projected from today's release day. */
  predicted: boolean;
  /** This day starts a new fill: a record, a manual reset, or the first day. */
  reset: 'record' | 'manual' | 'start' | null;
}

export type GaugeOwner = 'partner' | 'me';

export interface GaugeInput {
  cadence: number;
  startedOn: string | null;
  /** Days with at least one record (both partners' records count). */
  recordDates: Iterable<string>;
  /** This person's manual reset days. */
  resetDates: Iterable<string>;
}

/** The math input for one person's gauge, or null when it's off. */
export function gaugeInputFor(state: DesireGaugeState | undefined, owner: GaugeOwner, recordDates: Set<string>): GaugeInput | null {
  const g = owner === 'me' ? state?.me : state?.partner;
  if (!g?.enabled) return null;
  return {
    cadence: g.cadence_days,
    startedOn: g.started_on,
    recordDates,
    resetDates: g.resets.map((r) => r.reset_date),
  };
}

function releaseEvents(input: GaugeInput): Map<string, GaugeDay['reset']> {
  const events = new Map<string, GaugeDay['reset']>();
  if (input.startedOn) events.set(input.startedOn, 'start');
  for (const d of input.resetDates) events.set(d, 'manual');
  for (const d of input.recordDates) events.set(d, 'record');
  return events;
}

function levelFor(since: number, cadence: number): number {
  if (since <= 0) return 0;
  return Math.min(since / Math.max(1, cadence), 1);
}

/** The latest release day on or before `day` (null if the gauge hadn't started). */
export function releaseOn(input: GaugeInput, day: string): string | null {
  let best: string | null = null;
  for (const d of releaseEvents(input).keys()) {
    if (d <= day && (!best || d > best)) best = d;
  }
  if (best && input.startedOn && best < input.startedOn) return null;
  return best;
}

/**
 * The gauge for every day in [from, to]. Days before it started are absent.
 * Future days are projected from today's release day and stop at the first
 * predicted full day — after that we don't know.
 */
export function gaugeDays(input: GaugeInput, from: string, to: string, today: string): Map<string, GaugeDay> {
  const out = new Map<string, GaugeDay>();
  if (!input.startedOn) return out;
  const events = releaseEvents(input);
  const sorted = [...events.keys()].filter((d) => !input.startedOn || d >= input.startedOn).sort();
  const todayRelease = releaseOn(input, today);

  let day = from;
  let release: string | null = null;
  let idx = 0;
  // Release in force at `from`.
  while (idx < sorted.length && sorted[idx] <= from) release = sorted[idx++];
  let projectedFull = false;

  for (let guard = 0; day <= to && guard < 800; guard += 1) {
    if (day > today) {
      if (!todayRelease || projectedFull) break;
      const since = daysBetween(todayRelease, day);
      const level = levelFor(since, input.cadence);
      out.set(day, { level, over: 0, predicted: true, reset: null });
      if (level >= 1) projectedFull = true;
    } else {
      while (idx < sorted.length && sorted[idx] <= day) release = sorted[idx++];
      if (release) {
        const since = daysBetween(release, day);
        out.set(day, {
          level: levelFor(since, input.cadence),
          over: Math.max(0, since - input.cadence),
          predicted: false,
          reset: since === 0 ? (events.get(day) ?? null) : null,
        });
      }
    }
    day = addDays(day, 1);
  }
  return out;
}

export interface GaugeNow {
  level: number;
  /** Days since the release day. */
  since: number;
  /** Days past 100%. */
  over: number;
  /** The day it reaches (or reached) 100%. */
  fullOn: string;
  release: string;
}

export function gaugeNow(input: GaugeInput, today: string): GaugeNow | null {
  const release = releaseOn(input, today);
  if (!release) return null;
  const since = daysBetween(release, today);
  return {
    level: levelFor(since, input.cadence),
    since,
    over: Math.max(0, since - input.cadence),
    fullOn: addDays(release, input.cadence),
    release,
  };
}

/** "67%" */
export function pctLabel(level: number): string {
  return `${Math.round(level * 100)}%`;
}

/** The short in-cell tag for a full day: 滿💧 / 滿+2 / 預計滿. */
export function fullTag(day: GaugeDay): string {
  if (day.predicted) return tr('預計滿', 'Full');
  if (day.over > 0) return tr(`滿+${day.over}`, `Full+${day.over}`);
  return tr('滿💧', 'Full💧');
}

/** One sentence for screen readers / tooltips / the day card. */
export function gaugeDaySentence(name: string, day: GaugeDay): string {
  if (day.reset === 'record') return tr(`${name}：這天有紀錄，歸零重新累積`, `${name}: a record this day, so it starts again from 0`);
  if (day.reset === 'manual') return tr(`${name}：這天手動歸零`, `${name}: reset to 0 this day`);
  if (day.reset === 'start') return tr(`${name}：從這天開始累積`, `${name}: started filling this day`);
  if (day.level >= 1) {
    if (day.predicted) return tr(`${name}：預計這天滿 100%`, `${name}: expected to reach 100% this day`);
    if (day.over > 0) return tr(`${name}：已經滿了 ${day.over} 天`, `${name}: full for ${day.over} ${day.over === 1 ? 'day' : 'days'}`);
    return tr(`${name}：滿 100% 了`, `${name}: at 100%`);
  }
  return day.predicted
    ? tr(`${name}：預計 ${pctLabel(day.level)}`, `${name}: about ${pctLabel(day.level)} expected`)
    : tr(`${name}：${pctLabel(day.level)}`, `${name}: ${pctLabel(day.level)}`);
}
