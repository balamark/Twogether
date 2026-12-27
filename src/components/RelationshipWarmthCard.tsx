import React from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Heart, Sparkles } from 'lucide-react';
import { tr } from '../i18n/tr';
import type { RelationshipWarmth } from '../utils/intimacyHistory';

function formatYmdShort(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length !== 3) return ymd;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export interface RelationshipWarmthCardProps {
  warmth: RelationshipWarmth;
  partnerNickname?: string;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** Optional shortcut CTA to send a Date invitation directly. */
  onPlanDate?: () => void;
  /** Optional shortcut CTA to open 親密邀請紀錄 (used in 成長 tab). */
  onOpenHistory?: () => void;
}

/**
 * Non-KPI relationship warmth reflection card shared between the 成長 (Grow)
 * tab and 親密邀請紀錄 (Intimacy Invitation History).
 */
export const RelationshipWarmthCard: React.FC<RelationshipWarmthCardProps> = ({
  warmth,
  partnerNickname,
  collapsed = false,
  onToggleCollapsed,
  onPlanDate,
  onOpenHistory,
}) => {
  const partnerLabel = partnerNickname?.trim() || tr('對方', 'your partner');

  const initiativeCopy = (() => {
    switch (warmth.recentInitiative.tone) {
      case 'mutual':
        return {
          headline: tr('彼此都有主動發起', 'Both reaching out'),
          detail: tr('近 30 天雙方都有發出邀請，默契持續升溫中', 'Both of you have initiated invitations in the last 30 days'),
        };
      case 'me_only':
        return {
          headline: tr('最近有持續發起邀請', 'Keeping the spark going'),
          detail: tr('近 30 天主要由你先開口，也可以輕鬆問問對方想怎麼約', 'You\'ve initiated recently — feel free to invite their ideas too'),
        };
      case 'partner_only':
        return {
          headline: tr(`${partnerLabel}近期主動發起`, `${partnerLabel} reached out`),
          detail: tr('近 30 天由對方先開口，偶爾回送一次小邀請會很暖', 'Your partner initiated recently — sending a small invite back feels warm'),
        };
      default:
        return {
          headline: tr('最近步調稍微安靜', 'A quieter stretch lately'),
          detail: tr('近 30 天還沒有新邀請，挑個輕鬆的晚上主動約一下吧', 'No new invitations in the last 30 days — any calm evening is a good start'),
        };
    }
  })();

  return (
    <section
      className="bg-white rounded-2xl border border-petal-rule-soft shadow-soft p-4 sm:p-5"
      data-testid="relationship-warmth-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Heart className="w-4 h-4 text-petal-rose-deep shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-petal-ink leading-snug">
              {tr('關係溫度回顧', 'Relationship warmth')}
            </h3>
            {!collapsed && (
              <p className="text-xs text-petal-muted">
                {tr('回看你們一起留下的美好時刻，不打分數、只留紀念。', 'A gentle look back at your shared moments — memories, never a scoreboard.')}
              </p>
            )}
          </div>
        </div>
        {onToggleCollapsed && (
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            data-testid="warmth-collapse-toggle"
            className="inline-flex items-center gap-1 text-xs text-petal-muted hover:text-petal-ink px-2 py-1 -mr-1 rounded-lg hover:bg-petal-cream-2/50 transition-colors shrink-0"
          >
            <span>{collapsed ? tr('展開', 'Expand') : tr('收合', 'Collapse')}</span>
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        )}
      </div>

      {!collapsed && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-3.5" data-testid="warmth-grid">
            {/* 1. 本月一起完成了幾次約會 */}
            <div className="rounded-xl bg-petal-cream-2/40 p-3.5" data-testid="warmth-dates-month">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-petal-muted">{tr('本月一起完成的約會', 'Dates together this month')}</span>
                {warmth.upcomingDatesThisMonth > 0 && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-petal-rose-soft text-petal-rose-deep font-medium">
                    {tr(`另有 ${warmth.upcomingDatesThisMonth} 場已約好`, `${warmth.upcomingDatesThisMonth} upcoming`)}
                  </span>
                )}
              </div>
              <div className="mt-1 flex items-baseline gap-1">
                <span className="text-xl font-semibold tabular-nums text-petal-ink" data-testid="warmth-dates-count">
                  {warmth.datesThisMonth}
                </span>
                <span className="text-xs text-petal-muted">{tr('次', 'times')}</span>
              </div>
              <p className="mt-1 text-xs text-petal-ink-soft leading-relaxed">
                {warmth.datesThisMonth > 0
                  ? tr('包含約會邀請與記錄下來的約會時光', 'Includes accepted date invitations and logged dates')
                  : tr('發起「浪漫約會」邀請並完成後，就會累積在這裡', 'Send a Date invitation — completed dates appear here')}
              </p>
            </div>

            {/* 2. 最近一次共同體驗 */}
            <div className="rounded-xl bg-petal-cream-2/40 p-3.5" data-testid="warmth-latest-experience">
              <div className="text-[11px] text-petal-muted">{tr('最近一次共同體驗', 'Most recent shared moment')}</div>
              <div className="mt-1 text-sm font-medium text-petal-ink leading-snug line-clamp-2">
                {warmth.latestExperience
                  ? warmth.latestExperience.title || tr('一段珍貴的兩人時光', 'A cherished moment together')
                  : tr('等待你們的第一個紀錄', 'Waiting for your first moment')}
              </div>
              <p className="mt-1 text-xs text-petal-ink-soft">
                {warmth.latestExperience
                  ? tr(`記錄於 ${formatYmdShort(warmth.latestExperience.dateYmd)}`, `On ${formatYmdShort(warmth.latestExperience.dateYmd)}`)
                  : tr('完成約會或接受邀請後會出現在這裡', 'Appears once you share a date or accept an invite')}
              </p>
            </div>

            {/* 3. 今年累積了幾次特別的回憶 */}
            <div className="rounded-xl bg-petal-cream-2/40 p-3.5" data-testid="warmth-memories-year">
              <div className="text-[11px] text-petal-muted flex items-center gap-1">
                <Sparkles className="w-3 h-3 text-petal-rose-deep" aria-hidden="true" />
                <span>{tr('今年累積的特別回憶', 'Special memories this year')}</span>
              </div>
              <div className="mt-1 flex items-baseline gap-1">
                <span className="text-xl font-semibold tabular-nums text-petal-ink">{warmth.memoriesThisYear}</span>
                <span className="text-xs text-petal-muted">{tr('次', 'memories')}</span>
              </div>
              <p className="mt-1 text-xs text-petal-ink-soft leading-relaxed">
                {warmth.memoriesThisYear > 0
                  ? tr('每一次靠近，都在替這一年留下溫度', 'Every close moment adds warmth to your year')
                  : tr('今年的故事正準備從下一次約會開始', 'This year\'s story begins with your next shared moment')}
              </p>
            </div>

            {/* 4. 兩個人最近有沒有持續發起邀請 */}
            <div className="rounded-xl bg-petal-cream-2/40 p-3.5" data-testid="warmth-recent-initiative">
              <div className="text-[11px] text-petal-muted">{tr('最近彼此發起邀請的節奏', 'Recent invitation rhythm')}</div>
              <div className="mt-1 text-sm font-medium text-petal-ink leading-snug">
                {initiativeCopy.headline}
              </div>
              <p className="mt-1 text-xs text-petal-ink-soft leading-relaxed">
                {initiativeCopy.detail}
              </p>
            </div>
          </div>

          {(onPlanDate || onOpenHistory) && (
            <div className="mt-3.5 pt-3 border-t border-petal-rule-soft flex flex-wrap items-center justify-between gap-2">
              {onPlanDate ? (
                <button
                  type="button"
                  data-testid="warmth-plan-date-btn"
                  onClick={onPlanDate}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-petal-rose-deep hover:underline underline-offset-2"
                >
                  <span>🍷 {tr('安排一場浪漫約會', 'Plan a date night')}</span>
                </button>
              ) : (
                <span />
              )}
              {onOpenHistory && (
                <button
                  type="button"
                  data-testid="warmth-open-history-btn"
                  onClick={onOpenHistory}
                  className="inline-flex items-center gap-0.5 text-xs text-petal-muted hover:text-petal-ink transition-colors"
                >
                  <span>{tr('查看親密邀請紀錄', 'View invitation history')}</span>
                  <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
};

export default RelationshipWarmthCard;
