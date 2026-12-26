import { useState } from 'react';
import { tr, dateLocale } from '../i18n/tr';
import { apiService } from '../services/api';
import type { Notification } from '../App';
import { addDays } from '../utils/cycle';
import {
  GAUGE_NOTE_MAX,
  gaugeDaySentence,
  gaugeInputFor,
  gaugeNameOf,
  gaugeNow,
  monthlyCadenceAverages,
  pctLabel,
  paletteOf,
  type DesireGaugeState,
  type GaugeDay,
  type GaugeOwner,
  type MyGauge,
} from '../utils/desireGauge';

// 想要指數 summary card above the calendar, plus the day-card section.
// Shows the partner's gauge by default (that's the one you act on), with a
// 「TA 的 / 我的」 switch when both are on. Your own manual reset reasons are
// only ever shown to you — the API doesn't send the partner's.

function shortDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(dateLocale(), { month: 'numeric', day: 'numeric' });
}

function relativeDay(ymd: string, today: string): string {
  if (ymd === today) return tr('今天', 'today');
  if (ymd === addDays(today, 1)) return tr('明天', 'tomorrow');
  if (ymd === addDays(today, 2)) return tr('後天', 'in 2 days');
  return '';
}


interface DesireGaugeCardProps {
  state: DesireGaugeState;
  owner: GaugeOwner;
  onOwnerChange: (owner: GaugeOwner) => void;
  recordDates: Set<string>;
  today: string;
  partnerNickname: string;
  /** Optimistic cache update for my gauge. */
  patchMe: (patch: Partial<MyGauge>) => void;
  onOpenSettings: () => void;
  showNotification: (n: Omit<Notification, 'id'>) => void;
}

export default function DesireGaugeCard({
  state, owner, onOwnerChange, recordDates, today, partnerNickname, patchMe, onOpenSettings, showNotification,
}: DesireGaugeCardProps) {
  const [resetOpen, setResetOpen] = useState(false);
  const [resetDate, setResetDate] = useState(today);
  const [resetNote, setResetNote] = useState('');

  if (!state.available || !state.me) return null;
  const me = state.me;
  const partner = state.partner?.enabled ? state.partner : null;

  // Nobody has turned it on yet: a mini-onboarding card (value + CTA + sample).
  if (!me.enabled && !partner) {
    const sample = paletteOf('sky');
    return (
      <div className="mb-4 rounded-md border p-4" style={{ background: sample.soft, borderColor: sample.l2 }} data-testid="desire-gauge-onboarding">
        <div className="font-body text-sm font-semibold" style={{ color: sample.text }}>
          💧 {tr('想要指數已為你們開啟試用', 'The desire gauge is on trial for you two')}
        </div>
        <p className="font-body text-xs text-petal-ink-soft mt-1 leading-relaxed">
          {tr('不用開口，也能讓 TA 知道你現在有多想要。設定你大約幾天想要一次，日曆會像水位一樣慢慢漲滿，滿的時候會通知 TA。', 'Let your partner see how much you want it without having to say it. Set roughly how often you want it, the calendar fills up like a water level, and your partner is notified when it\'s full.')}
        </p>
        <div className="mt-3 flex items-center gap-3">
          <div className="flex-1 h-2 rounded-full overflow-hidden" style={{ background: sample.l1 }} aria-hidden="true">
            <div className="h-full rounded-full" style={{ width: '67%', background: `linear-gradient(90deg, ${sample.l3}, ${sample.full})` }} />
          </div>
          <span className="font-body text-[11px] text-petal-muted">{tr('範例：每 3 天一次，第 2 天 67%', 'Sample: every 3 days, day 2 = 67%')}</span>
        </div>
        <button
          type="button"
          onClick={onOpenSettings}
          data-testid="desire-gauge-open-settings"
          className="mt-3 px-4 py-2 rounded-md bg-petal-ink text-petal-cream font-body text-sm hover:bg-pink-700"
        >
          {tr('到設定開啟 →', 'Turn it on in Settings →')}
        </button>
      </div>
    );
  }

  const effectiveOwner: GaugeOwner = owner === 'partner' && partner ? 'partner' : me.enabled ? 'me' : 'partner';
  const gauge = effectiveOwner === 'me' ? me : partner!;
  const palette = paletteOf(gauge.color);
  const name = gaugeNameOf(gauge);
  const input = gaugeInputFor(state, effectiveOwner, recordDates);
  const now = input ? gaugeNow(input, today) : null;
  const ownerLabel = effectiveOwner === 'me'
    ? tr(`我的${name}`, `My ${name}`)
    : tr(`${partner?.nickname || partnerNickname || '另一半'}的${name}`, `${partner?.nickname || partnerNickname || 'Partner'}'s ${name}`);

  let status = '';
  if (now) {
    if (now.level < 1) {
      const rel = relativeDay(now.fullOn, today);
      status = tr(
        `每 ${gauge.cadence_days} 天一次・預計 ${shortDate(now.fullOn)}${rel ? `（${rel}）` : ''}滿`,
        `Every ${gauge.cadence_days} ${gauge.cadence_days === 1 ? 'day' : 'days'} · full on ${shortDate(now.fullOn)}${rel ? ` (${rel})` : ''}`,
      );
    } else if (now.over === 0) {
      status = tr('今天滿 100% 了 💧', 'Full today 💧');
    } else {
      status = tr(`已經滿了 ${now.over} 天`, `Full for ${now.over} ${now.over === 1 ? 'day' : 'days'}`);
    }
  }

  const submitReset = async () => {
    const note = resetNote.trim();
    const date = resetDate || today;
    const tempId = `tmp-${Date.now()}`;
    const before = me.resets;
    // Optimistic: the gauge drops right away; rolled back if the save fails.
    patchMe({ resets: [{ id: tempId, reset_date: date, note: note || null }, ...before] });
    setResetOpen(false);
    setResetNote('');
    try {
      const saved = await apiService.createDesireGaugeReset({ resetDate: date, note });
      patchMe({ resets: [saved, ...before] });
      showNotification({ type: 'success', title: tr('已歸零', 'Reset to 0'), message: tr('TA 只會看到量條歸零，看不到原因。', 'Your partner only sees the gauge drop to 0, not the reason.'), duration: 3000 });
    } catch (e) {
      patchMe({ resets: before });
      showNotification({ type: 'error', title: tr('歸零沒有成功', 'Reset didn\'t go through'), message: (e as Error)?.message || tr('量條維持原狀，請稍後再試一次', 'The gauge is unchanged. Try again in a moment'), duration: 5000 });
    }
  };

  return (
    <div
      className="mb-4 rounded-md border p-3 sm:p-4"
      style={{ background: palette.soft, borderColor: palette.l2 }}
      data-testid="desire-gauge-card"
      data-owner={effectiveOwner}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-body text-sm font-semibold" style={{ color: palette.text }} data-testid="desire-gauge-title">💧 {ownerLabel}</span>
        {partner && me.enabled && (
          <span className="inline-flex rounded-full border overflow-hidden text-[11px] font-body" style={{ borderColor: palette.l2 }} role="tablist">
            {(['partner', 'me'] as const).map((o) => (
              <button
                key={o}
                type="button"
                role="tab"
                aria-selected={effectiveOwner === o}
                data-testid={`desire-gauge-owner-${o}`}
                onClick={() => onOwnerChange(o)}
                className="px-2.5 py-1"
                style={effectiveOwner === o ? { background: palette.full, color: '#fff' } : { color: palette.text }}
              >
                {o === 'partner' ? tr('TA 的', 'Partner\'s') : tr('我的', 'Mine')}
              </button>
            ))}
          </span>
        )}
      </div>

      {now ? (
        <>
          <div className="flex items-baseline justify-between gap-2 mt-1">
            <span className="font-display text-2xl font-semibold" style={{ color: palette.text }} data-testid="desire-gauge-pct">{pctLabel(now.level)}</span>
            <span className="font-body text-xs text-petal-ink-soft text-right" data-testid="desire-gauge-status">{status}</span>
          </div>
          <div
            className="h-2 rounded-full overflow-hidden mt-1.5"
            style={{ background: palette.l1 }}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(now.level * 100)}
            aria-label={ownerLabel}
          >
            <div className="h-full rounded-full transition-all" style={{ width: pctLabel(now.level), background: `linear-gradient(90deg, ${palette.l3}, ${palette.full})` }} />
          </div>
        </>
      ) : (
        <p className="font-body text-xs text-petal-ink-soft mt-1">{tr('從今天開始累積。', 'Starts filling from today.')}</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 mt-2">
        <span className="font-body text-[11px] text-petal-muted">
          {effectiveOwner === 'partner'
            ? tr('滿 100% 時會通知你・記一筆紀錄就會歸零', 'You\'re notified at 100% · logging a record resets it')
            : state.paired
              ? tr('滿 100% 時會通知 TA・記一筆紀錄就會歸零', 'Your partner is notified at 100% · logging a record resets it')
              : tr('配對後，滿 100% 時會通知 TA', 'Once paired, your partner is notified at 100%')}
        </span>
        {effectiveOwner === 'me' && !resetOpen && (
          <button
            type="button"
            data-testid="desire-gauge-reset-open"
            onClick={() => { setResetDate(today); setResetOpen(true); }}
            className="font-body text-xs underline underline-offset-2"
            style={{ color: palette.text }}
          >
            ↺ {tr('手動歸零', 'Reset to 0')}
          </button>
        )}
        {effectiveOwner === 'partner' && !me.enabled && (
          <button type="button" onClick={onOpenSettings} className="font-body text-xs underline underline-offset-2" style={{ color: palette.text }}>
            {tr('也開啟我的', 'Turn mine on too')}
          </button>
        )}
      </div>

      {effectiveOwner === 'me' && resetOpen && (
        <div className="mt-3 rounded-md bg-white/80 border p-3 space-y-2" style={{ borderColor: palette.l2 }} data-testid="desire-gauge-reset-form">
          <p className="font-body text-xs text-petal-ink-soft">
            {tr('量條會從這天重新累積。原因只有你看得到，TA 只會看到歸零。', 'The gauge starts again from this day. Only you can see the reason; your partner only sees it reset.')}
          </p>
          <label className="block font-body text-xs text-petal-ink">
            {tr('哪一天', 'Day')}
            <input
              type="date"
              value={resetDate}
              min={me.started_on ?? undefined}
              max={today}
              onChange={(e) => setResetDate(e.target.value)}
              className="mt-1 block w-full rounded-md border border-petal-rule px-2 py-1.5 text-sm"
              data-testid="desire-gauge-reset-date"
            />
          </label>
          <label className="block font-body text-xs text-petal-ink">
            {tr('原因（選填，只有你看得到）', 'Reason (optional, only you can see it)')}
            <textarea
              value={resetNote}
              maxLength={GAUGE_NOTE_MAX}
              rows={2}
              onChange={(e) => setResetNote(e.target.value)}
              placeholder={tr('例如：自己處理了', 'e.g. took care of it myself')}
              className="mt-1 block w-full rounded-md border border-petal-rule px-2 py-1.5 text-sm"
              data-testid="desire-gauge-reset-note"
            />
          </label>
          <div className="flex gap-2 justify-end">
            <button type="button" onClick={() => setResetOpen(false)} className="px-3 py-1.5 font-body text-sm text-petal-ink-soft">
              {tr('取消', 'Cancel')}
            </button>
            <button
              type="button"
              onClick={submitReset}
              data-testid="desire-gauge-reset-submit"
              className="px-3 py-1.5 rounded-md font-body text-sm text-white"
              style={{ background: palette.full }}
            >
              {tr('歸零', 'Reset')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Day card section ──────────────────────────────────────────────────────────
interface DesireGaugeDaySectionProps {
  date: string;
  state: DesireGaugeState;
  partnerNickname: string;
  myDay: GaugeDay | null;
  partnerDay: GaugeDay | null;
  patchMe: (patch: Partial<MyGauge>) => void;
  showNotification: (n: Omit<Notification, 'id'>) => void;
}

export function DesireGaugeDaySection({ date, state, partnerNickname, myDay, partnerDay, patchMe, showNotification }: DesireGaugeDaySectionProps) {
  const me = state.me;
  const partner = state.partner?.enabled ? state.partner : null;
  const myResets = me?.enabled ? me.resets.filter((r) => r.reset_date === date) : [];
  if (!partnerDay && !myDay && myResets.length === 0) return null;

  const removeReset = async (id: string) => {
    if (!me) return;
    const before = me.resets;
    patchMe({ resets: before.filter((r) => r.id !== id) });
    try {
      if (!id.startsWith('tmp-')) await apiService.deleteDesireGaugeReset(id);
    } catch (e) {
      patchMe({ resets: before });
      showNotification({ type: 'error', title: tr('沒有刪除成功', 'Couldn\'t delete'), message: (e as Error)?.message || tr('歸零紀錄還在，請稍後再試一次', 'The reset is still there. Try again in a moment'), duration: 5000 });
    }
  };

  const line = (who: string, day: GaugeDay, color: string) => (
    <p className="font-body text-sm text-petal-ink flex items-center gap-2">
      <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: color }} aria-hidden="true" />
      {gaugeDaySentence(who, day)}
    </p>
  );

  // Right under the header (cycle tracking off) it needs no divider of its own.
  return (
    <section className="pt-4 border-t border-petal-rule-soft space-y-2 [&:nth-child(2)]:pt-0 [&:nth-child(2)]:border-t-0" data-testid="day-desire-gauge">
      <div className="font-body text-[11px] font-medium uppercase tracking-[0.14em] text-petal-muted">
        💧 {tr('想要指數', 'Desire gauge')}
      </div>
      {partner && partnerDay && line(
        tr(`${partner.nickname || partnerNickname || '另一半'}的${gaugeNameOf(partner)}`, `${partner.nickname || partnerNickname || 'Partner'}'s ${gaugeNameOf(partner)}`),
        partnerDay,
        paletteOf(partner.color).l4,
      )}
      {me?.enabled && myDay && line(tr(`我的${gaugeNameOf(me)}`, `My ${gaugeNameOf(me)}`), myDay, paletteOf(me.color).l4)}
      {myResets.map((r) => (
        <div key={r.id} className="rounded-md bg-petal-cream-2/60 px-3 py-2 flex items-start justify-between gap-3" data-testid="day-desire-gauge-reset">
          <div className="font-body text-xs text-petal-ink-soft">
            ↺ {tr('你在這天手動歸零', 'You reset it this day')}
            {r.note && <div className="text-petal-ink mt-0.5">「{r.note}」<span className="text-petal-muted">{tr('（只有你看得到）', ' (only you can see this)')}</span></div>}
          </div>
          <button type="button" onClick={() => removeReset(r.id)} className="font-body text-xs text-petal-muted underline shrink-0" data-testid="day-desire-gauge-reset-delete">
            {tr('取消歸零', 'Undo')}
          </button>
        </div>
      ))}
    </section>
  );
}

// ── Monthly cadence history card ──────────────────────────────────────────────
interface DesireGaugeCadenceHistoryProps {
  state: DesireGaugeState;
  owner: GaugeOwner;
  recordDates: Set<string>;
  today: string;
  partnerNickname: string;
}

export function DesireGaugeCadenceHistory({
  state, owner, recordDates, today, partnerNickname,
}: DesireGaugeCadenceHistoryProps) {
  if (!state.available || !state.me) return null;
  const me = state.me;
  const partner = state.partner?.enabled ? state.partner : null;
  if (!me.enabled && !partner) return null;

  const effectiveOwner: GaugeOwner = owner === 'partner' && partner ? 'partner' : me.enabled ? 'me' : 'partner';
  const gauge = effectiveOwner === 'me' ? me : partner!;
  const input = gaugeInputFor(state, effectiveOwner, recordDates);
  if (!input) return null;

  const months = monthlyCadenceAverages(input, today);
  if (months.length === 0) return null;

  const palette = paletteOf(gauge.color);
  const name = gaugeNameOf(gauge);
  const ownerLabel = effectiveOwner === 'me'
    ? tr(`我的${name}`, `My ${name}`)
    : tr(`${partner?.nickname || partnerNickname || '另一半'}的${name}`, `${partner?.nickname || partnerNickname || 'Partner'}'s ${name}`);

  const visible = months.slice(-12);
  const spansYears = new Set(visible.map((m) => m.year)).size > 1;
  const maxAvg = Math.max(1, ...visible.map((m) => m.avgCadence));
  const first = months[0];
  const latest = months[months.length - 1];
  const overallDelta = months.length >= 2 ? Math.round((latest.avgCadence - first.avgCadence) * 10) / 10 : null;
  const changes = (gauge.cadence_history || []).slice().sort((a, b) => a.effective_from.localeCompare(b.effective_from));

  const formatAvg = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  const formatMonth = (year: number, monthIndex: number) =>
    spansYears
      ? tr(`${String(year).slice(2)}/${monthIndex}月`, `${String(year).slice(2)}/${String(monthIndex).padStart(2, '0')}`)
      : tr(`${monthIndex}月`, new Date(year, monthIndex - 1, 1).toLocaleDateString('en-US', { month: 'short' }));

  return (
    <div
      className="bg-white rounded-md border border-petal-rule p-5 sm:p-6 space-y-4"
      data-testid="desire-gauge-cadence-history"
      data-owner={effectiveOwner}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-body text-[11px] font-medium uppercase tracking-[0.14em] text-petal-muted">
            {tr('頻率歷史趨勢', 'Cadence history')}
          </div>
          <h4 className="font-body text-sm font-semibold mt-0.5" style={{ color: palette.text }}>
            💧 {tr(`${ownerLabel}・每月平均頻率`, `${ownerLabel} · Monthly average cadence`)}
          </h4>
        </div>
        {overallDelta !== null ? (
          <span
            data-testid="cadence-overall-delta"
            className="inline-flex items-center rounded-full px-2.5 py-1 font-body text-xs font-medium"
            style={{ background: palette.soft, color: palette.text, border: `1px solid ${palette.l2}` }}
          >
            {overallDelta === 0
              ? tr(`維持每 ${formatAvg(latest.avgCadence)} 天`, `Steady at ${formatAvg(latest.avgCadence)}d`)
              : overallDelta > 0
                ? tr(`由 ${formatAvg(first.avgCadence)} 天 → ${formatAvg(latest.avgCadence)} 天（+${formatAvg(overallDelta)} 天）`, `${formatAvg(first.avgCadence)}d → ${formatAvg(latest.avgCadence)}d (+${formatAvg(overallDelta)}d)`)
                : tr(`由 ${formatAvg(first.avgCadence)} 天 → ${formatAvg(latest.avgCadence)} 天（${formatAvg(overallDelta)} 天）`, `${formatAvg(first.avgCadence)}d → ${formatAvg(latest.avgCadence)}d (${formatAvg(overallDelta)}d)`)}
          </span>
        ) : (
          <span
            className="inline-flex items-center rounded-full px-2.5 py-1 font-body text-xs font-medium"
            style={{ background: palette.soft, color: palette.text, border: `1px solid ${palette.l2}` }}
          >
            {tr(`本月平均每 ${formatAvg(latest.avgCadence)} 天`, `This month: every ${formatAvg(latest.avgCadence)}d`)}
          </span>
        )}
      </div>

      <p className="font-body text-xs text-petal-muted leading-relaxed">
        {tr('依各時期設定的頻率加權計算每個月平均天數；之後調整頻率時，過去月份的歷史水位與平均值都會完整保留。', 'Day-weighted monthly average of your target cadence. Adjusting it later keeps past months and calendar history intact.')}
      </p>

      {/* Monthly bars */}
      <div className="overflow-x-auto pb-1">
        <div className="grid gap-2 items-end min-w-0" style={{ gridTemplateColumns: `repeat(${visible.length}, minmax(48px, 1fr))` }}>
          {visible.map((m) => {
            const pct = Math.max(18, Math.round((m.avgCadence / maxAvg) * 100));
            return (
              <div
                key={m.month}
                data-testid={`cadence-month-${m.month}`}
                className="flex flex-col items-center gap-1"
              >
                <span className="font-body text-xs font-semibold" style={{ color: palette.text }}>
                  {formatAvg(m.avgCadence)}{tr('天', 'd')}
                </span>
                <div className="w-full max-w-[36px] h-20 rounded-sm bg-gray-100 flex items-end overflow-hidden border border-gray-200/70">
                  <div
                    className="w-full rounded-t-sm transition-all"
                    style={{
                      height: `${pct}%`,
                      background: `linear-gradient(180deg, ${palette.l3}, ${palette.full})`,
                    }}
                  />
                </div>
                <span className="font-body text-[11px] text-petal-ink-soft font-medium">
                  {formatMonth(m.year, m.monthIndex)}
                </span>
                <span className="font-body text-[10px] text-petal-muted leading-none">
                  {m.deltaFromPrev === null
                    ? tr('起點', 'Start')
                    : m.deltaFromPrev === 0
                      ? '＝'
                      : `${m.deltaFromPrev > 0 ? '+' : ''}${formatAvg(m.deltaFromPrev)}`}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Setting adjustment milestones */}
      {changes.length >= 2 && (
        <div className="pt-3 border-t border-petal-rule-soft">
          <div className="font-body text-[11px] text-petal-muted mb-1.5">
            {tr('頻率調整紀錄', 'Cadence adjustments')}
          </div>
          <div className="flex flex-wrap gap-1.5" data-testid="cadence-adjustment-log">
            {changes.slice(-8).map((c) => (
              <span
                key={c.effective_from}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-body text-[11px] bg-petal-cream-2/70 text-petal-ink-soft border border-petal-rule-soft"
              >
                <span>{c.effective_from.replace(/-/g, '/')}</span>
                <span className="font-semibold" style={{ color: palette.text }}>
                  {tr(`每 ${c.cadence_days} 天`, `${c.cadence_days}d`)}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

