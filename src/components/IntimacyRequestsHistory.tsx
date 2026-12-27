import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Heart,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import apiService from '../services/api';
import type { IntimacyRequest, IntimacyRequestStats, IntimacyRequestNudge } from '../services/api';
import IntimacyRequestDetailModal from './IntimacyRequestDetailModal';
import AlternativePlansPanel from './AlternativePlansPanel';
import type { PlanScript } from './AlternativePlansPanel';
import { intimacyStatusLabel, intimacyStatusBadgeClass, isAwaitingResponse } from './intimacyStatus';
import { useTimezone } from '../contexts/TimezoneContext';
import { formatDate, formatDateTime } from '../utils/datetime';
import { tr } from '../i18n/tr';
import { useHistoryState } from '../hooks/useHistoryState';
import { useCachedQuery } from '../services/queryCache';
import {
  computeDashboardMetrics,
  computeRelationshipWarmth,
  filterAndSortRequests,
  needsMessageTruncation,
  type RelationshipWarmth,
  type SortOption,
  type StatusFilter,
  type WarmthRecordInput,
} from '../utils/intimacyHistory';

interface User {
  id: string;
  email: string;
  nickname: string;
  partnerId?: string;
  partnerNickname?: string;
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  partnerConnected: boolean;
}

interface IntimacyRequestsHistoryProps {
  authState: AuthState;
  partnerNickname?: string;
  /** Couple's intimate records — powers the 關係回顧 (relationship warmth) card. */
  intimateRecords?: WarmthRecordInput[];
  /** Navigate to the roleplay view and open the named script. */
  onViewScript?: (title: string) => void;
  /** Empty-state CTA: open the send-invite form. */
  onSendInvite?: () => void;
  /** The couple's roleplay scripts, offered when building a 共同方案. */
  scripts?: PlanScript[];
  /** Open on this tab (e.g. 共同方案 from the invite modal), then consumed. */
  requestedTab?: 'plans' | null;
  onRequestedTabConsumed?: () => void;
}

type FeedbackState = { type: 'success' | 'error'; message: string };
type Tab = 'received' | 'sent' | 'plans';
type HistoryData = { items: IntimacyRequest[]; stats: IntimacyRequestStats; nudge: IntimacyRequestNudge };

const EMPTY_ITEMS: IntimacyRequest[] = [];
const EMPTY_RECORDS: WarmthRecordInput[] = [];
const STATS_COLLAPSED_KEY = 'tw:intimacyStatsCollapsed';
const WARMTH_COLLAPSED_KEY = 'tw:intimacyWarmthCollapsed';

function readBoolPref(key: string, fallback = false): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function writeBoolPref(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function formatYmdShort(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length !== 3) return ymd;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export const IntimacyRequestsHistory: React.FC<IntimacyRequestsHistoryProps> = ({
  authState,
  partnerNickname,
  intimateRecords,
  onViewScript,
  onSendInvite,
  scripts,
  requestedTab,
  onRequestedTabConsumed,
}) => {
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailFeedback, setEmailFeedback] = useState<FeedbackState | null>(null);
  const [tab, setTab] = useState<Tab>('received');
  const [tabInitialized, setTabInitialized] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortOption>('newest');
  const [statsCollapsed, setStatsCollapsed] = useState(() => readBoolPref(STATS_COLLAPSED_KEY, false));
  const [warmthCollapsed, setWarmthCollapsed] = useState(() => readBoolPref(WARMTH_COLLAPSED_KEY, false));
  // Plan to scroll to / highlight when jumping in from an invitation.
  const [focusPlanId, setFocusPlanId] = useState<string | null>(null);
  // History-backed so 上一頁 closes the detail modal instead of leaving.
  const [detailOpenId, setDetailOpenId] = useHistoryState<string | null>('intimacy:detail', null, { scrollTop: false });

  const me = authState.user?.nickname || '';
  const meId = authState.user?.id || '';
  const tz = useTimezone();

  // Cached (src/services/queryCache.ts): coming back to this page paints the
  // last list instantly and refreshes in the background, instead of a spinner
  // — and a slow server can no longer blank a page you've already seen.
  const history = useCachedQuery<HistoryData>(
    authState.isAuthenticated && meId ? `/intimacy-requests|history|${meId}` : null,
    async () => {
      const [items, statsResponse] = await Promise.all([
        apiService.getIntimacyRequests(),
        apiService.getIntimacyRequestStats(),
      ]);
      return { items, stats: statsResponse.statistics, nudge: statsResponse.nudge };
    },
  );
  const items = history.data?.items ?? EMPTY_ITEMS;
  const stats = history.data?.stats ?? null;
  const nudge = history.data?.nudge ?? null;
  const loading = history.loading;
  const error = history.error ? (history.error.message || tr('載入失敗', 'Couldn\'t load')) : null;
  const refetch = history.refetch;

  const records = intimateRecords ?? EMPTY_RECORDS;

  useEffect(() => {
    setEmailFeedback(null);
    setSendingEmail(false);
  }, [authState.isAuthenticated]);

  const { sent, received } = useMemo(() => {
    const s: IntimacyRequest[] = [];
    const r: IntimacyRequest[] = [];
    items.forEach((it) => {
      if (it.direction === 'sent') {
        s.push(it);
      } else if (it.direction === 'received') {
        r.push(it);
      } else if (it.senderId && it.senderId === meId) {
        s.push(it);
      } else if (it.receiverId && it.receiverId === meId) {
        r.push(it);
      } else if (it.senderNickname === me) {
        s.push(it);
      } else if (it.receiverNickname === me) {
        r.push(it);
      }
    });
    return { sent: s, received: r };
  }, [items, me, meId]);

  const pendingReceivedCount = useMemo(
    () => received.filter((r) => isAwaitingResponse(r.status, r.requestType)).length,
    [received],
  );

  const warmth = useMemo(
    () =>
      computeRelationshipWarmth({
        items,
        records,
        meId,
        meNickname: me,
        tz,
      }),
    [items, records, meId, me, tz],
  );

  useEffect(() => {
    if (!requestedTab) return;
    setTab(requestedTab);
    setTabInitialized(true); // don't let the smart default override it
    onRequestedTabConsumed?.();
  }, [requestedTab, onRequestedTabConsumed]);

  // Smart default: open on 我收到的 when there's something actionable; otherwise 我發送的.
  useEffect(() => {
    if (tabInitialized || loading || items.length === 0) return;
    const hasPendingReceived = received.some((r) => isAwaitingResponse(r.status, r.requestType));
    setTab(hasPendingReceived ? 'received' : sent.length > 0 ? 'sent' : 'received');
    setTabInitialized(true);
  }, [tabInitialized, loading, items.length, received, sent]);

  const toggleStatsCollapsed = useCallback(() => {
    setStatsCollapsed((prev) => {
      const next = !prev;
      writeBoolPref(STATS_COLLAPSED_KEY, next);
      return next;
    });
  }, []);

  const toggleWarmthCollapsed = useCallback(() => {
    setWarmthCollapsed((prev) => {
      const next = !prev;
      writeBoolPref(WARMTH_COLLAPSED_KEY, next);
      return next;
    });
  }, []);

  const handleSendNudgeEmail = useCallback(async () => {
    if (!nudge?.message) {
      setEmailFeedback({ type: 'error', message: tr('目前沒有需要提醒的訊息。', 'No reminders needed right now.') });
      return;
    }

    try {
      setSendingEmail(true);
      setEmailFeedback(null);
      const responseMessage = await apiService.sendIntimacyNudgeEmail();
      setEmailFeedback({ type: 'success', message: responseMessage });
    } catch (err) {
      setEmailFeedback({
        type: 'error',
        message: (err as Error)?.message || tr('寄送失敗，請稍後再試。', 'Couldn\'t send. Please try again in a moment.'),
      });
    } finally {
      setSendingEmail(false);
    }
  }, [nudge]);

  const activeItems = useMemo(
    () => (tab === 'received' ? received : tab === 'sent' ? sent : EMPTY_ITEMS),
    [tab, received, sent],
  );

  const pendingInActiveTab = useMemo(
    () => activeItems.filter((it) => isAwaitingResponse(it.status, it.requestType)).length,
    [activeItems],
  );

  const visibleItems = useMemo(
    () => filterAndSortRequests(activeItems, { query: searchQuery, statusFilter, sortBy }),
    [activeItems, searchQuery, statusFilter, sortBy],
  );

  if (!authState.isAuthenticated) {
    return (
      <div className="text-center py-10 text-gray-500">
        {tr('請先登入以查看歷史親密邀請', 'Please sign in to see your past intimacy invitations')}
      </div>
    );
  }

  const activeEmptyText =
    tab === 'received' ? tr('尚無收到紀錄', 'Nothing received yet') : tr('尚無發送紀錄', 'Nothing sent yet');
  const isFiltered = searchQuery.trim().length > 0 || statusFilter !== 'all';
  const detailRequest = detailOpenId ? items.find((it) => it.id === detailOpenId) ?? null : null;

  const listHeading =
    statusFilter === 'pending'
      ? tr('待回應的邀請', 'Awaiting reply')
      : statusFilter === 'accepted'
        ? tr('已接受的邀請', 'Accepted invitations')
        : statusFilter === 'declined'
          ? tr('已婉拒的邀請', 'Declined invitations')
          : tr('最近的邀請', 'Recent invitations');

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Compact Page Header */}
      <div className="border-b border-petal-rule pb-4">
        <div className="font-body text-[11px] font-medium uppercase tracking-[0.18em] text-petal-muted mb-1.5">
          {tr('— 紀錄', '— History')}
        </div>
        <h2 className="font-display text-2xl sm:text-3xl font-light tracking-tight text-petal-ink leading-[1.15]">
          {tr('親密', 'Intimacy')}
          <em className="not-italic font-light italic text-pink-600">{tr('邀請紀錄', ' invitations')}</em>
        </h2>
        <p className="font-display italic font-light text-sm text-petal-muted mt-1">
          {tr('查看你們之間的每一次邀請與回應。', 'See every invitation and reply between the two of you.')}
        </p>
      </div>

      {loading && (
        <div className="flex items-center justify-center py-10">
          <div className="animate-spin rounded-full h-6 w-6 border-2 border-petal-rule border-t-petal-rose-deep" />
        </div>
      )}

      {error && (
        <div className="text-center space-y-3" role="alert">
          <p className="font-display italic text-petal-rose-deep">{error}</p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full border border-petal-rule font-body text-sm text-petal-ink hover:bg-petal-cream-2"
          >
            <RefreshCw className="w-4 h-4" />
            {tr('重新載入', 'Try again')}
          </button>
        </div>
      )}

      {!loading && !error && (
        <>
          {/* 1. Compact Collapsible Dashboard Card */}
          <StatsDashboardCard
            stats={stats}
            nudge={nudge}
            collapsed={statsCollapsed}
            onToggleCollapsed={toggleStatsCollapsed}
            onSendNudgeEmail={handleSendNudgeEmail}
            sendingEmail={sendingEmail}
            feedback={emailFeedback}
          />

          {/* 2. Invitations Card with Segmented Control + Quick Search/Filter/Sort */}
          <section className="bg-white rounded-2xl border border-petal-rule-soft shadow-soft p-4 sm:p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-petal-ink">{tr('邀請紀錄', 'Invitation records')}</h3>
              {onSendInvite && (
                <button
                  type="button"
                  onClick={onSendInvite}
                  className="text-xs font-medium text-petal-rose-deep hover:underline underline-offset-2"
                >
                  {tr('+ 發起邀請', '+ New invite')}
                </button>
              )}
            </div>

            {/* Single-row iOS-style Segmented Control */}
            <nav
              className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-petal-cream-2 mb-4"
              role="tablist"
              aria-label={tr('親密邀請紀錄', 'Intimacy invitation history')}
              data-testid="intimacy-segmented-tabs"
            >
              <SegmentedTab
                active={tab === 'received'}
                onClick={() => setTab('received')}
                label={tr('收到的', 'Received')}
                ariaLabel={`${tr('我收到的', 'Received')} ${received.length}`}
                count={received.length}
                hasAlertDot={pendingReceivedCount > 0}
              />
              <SegmentedTab
                active={tab === 'sent'}
                onClick={() => setTab('sent')}
                label={tr('發送的', 'Sent')}
                ariaLabel={`${tr('我發送的', 'Sent')} ${sent.length}`}
                count={sent.length}
              />
              <SegmentedTab
                active={tab === 'plans'}
                onClick={() => setTab('plans')}
                label={tr('共同方案', 'Shared plans')}
                ariaLabel={tr('共同方案', 'Shared plans')}
              />
            </nav>

            {tab === 'plans' ? (
              <AlternativePlansPanel
                partnerNickname={partnerNickname}
                onSendInvite={onSendInvite}
                scripts={scripts}
                onViewScript={onViewScript}
                focusPlanId={focusPlanId}
              />
            ) : (
              <>
                {/* Search & Status Filter Toolbar */}
                {activeItems.length > 0 && (
                  <div className="space-y-2.5 mb-4">
                    <div className="relative">
                      <Search
                        className="w-4 h-4 text-petal-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder={tr('搜尋邀請或劇本…', 'Search invitations or scripts…')}
                        aria-label={tr('搜尋邀請或劇本', 'Search invitations or scripts')}
                        data-testid="intimacy-search-input"
                        className="w-full pl-9 pr-8 py-2 text-sm rounded-xl border border-petal-rule-soft bg-petal-cream-2/40 text-petal-ink placeholder:text-petal-muted focus:outline-none focus:border-petal-rose-deep focus:bg-white transition-colors"
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          onClick={() => setSearchQuery('')}
                          aria-label={tr('清除搜尋', 'Clear search')}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-petal-muted hover:text-petal-ink p-0.5 rounded-full"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    <div
                      className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
                      role="group"
                      aria-label={tr('依狀態篩選', 'Filter by status')}
                    >
                      <FilterPill
                        active={statusFilter === 'all'}
                        onClick={() => setStatusFilter('all')}
                        label={tr('全部', 'All')}
                        testId="intimacy-filter-all"
                      />
                      <FilterPill
                        active={statusFilter === 'pending'}
                        onClick={() => setStatusFilter('pending')}
                        label={tr('待回應', 'Pending')}
                        badge={pendingInActiveTab > 0 ? pendingInActiveTab : undefined}
                        testId="intimacy-filter-pending"
                      />
                      <FilterPill
                        active={statusFilter === 'accepted'}
                        onClick={() => setStatusFilter('accepted')}
                        label={tr('已接受', 'Accepted')}
                        testId="intimacy-filter-accepted"
                      />
                      <FilterPill
                        active={statusFilter === 'declined'}
                        onClick={() => setStatusFilter('declined')}
                        label={tr('已婉拒', 'Declined')}
                        testId="intimacy-filter-declined"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1">
                      <div className="text-xs font-medium text-petal-ink-soft">
                        {listHeading}
                        {isFiltered && (
                          <span className="ml-1.5 font-normal text-petal-muted">
                            ({visibleItems.length}/{activeItems.length})
                          </span>
                        )}
                      </div>
                      <label className="inline-flex items-center gap-1.5 text-xs text-petal-muted">
                        <span className="sr-only">{tr('排序方式', 'Sort by')}</span>
                        <select
                          value={sortBy}
                          onChange={(e) => setSortBy(e.target.value as SortOption)}
                          data-testid="intimacy-sort-select"
                          aria-label={tr('排序方式', 'Sort invitations')}
                          className="text-xs text-petal-ink-soft bg-transparent border-0 py-0.5 pl-1 pr-6 rounded-md focus:outline-none focus:ring-1 focus:ring-petal-rose-deep/40 cursor-pointer"
                        >
                          <option value="newest">{tr('最新優先', 'Newest first')}</option>
                          <option value="oldest">{tr('最舊優先', 'Oldest first')}</option>
                          <option value="scheduled">{tr('依預約時間', 'By scheduled time')}</option>
                        </select>
                      </label>
                    </div>
                  </div>
                )}

                <RequestList
                  items={visibleItems}
                  totalInTab={activeItems.length}
                  isFiltered={isFiltered}
                  onResetFilters={() => {
                    setSearchQuery('');
                    setStatusFilter('all');
                  }}
                  emptyText={activeEmptyText}
                  emptyAction={
                    tab === 'sent' && onSendInvite ? (
                      <div className="mt-3 space-y-2">
                        <p className="text-xs text-petal-ink-soft max-w-xs mx-auto leading-relaxed">
                          {tr(
                            '挑一種心情或一部劇本，讓另一半知道你今晚想靠近；對方可以接受、改時間或提替代方案。',
                            'Pick a mood or a script to let your partner know you\'d like to be close tonight. They can accept, suggest another time, or offer an alternative.',
                          )}
                        </p>
                        <button
                          type="button"
                          data-testid="intimacy-empty-send"
                          onClick={onSendInvite}
                          className="px-4 py-2 rounded-full bg-petal-rose-deep text-white text-sm font-medium shadow-sm hover:opacity-90 active:scale-[0.98] transition"
                        >
                          {tr('發出第一個邀請', 'Send your first invitation')}
                        </button>
                      </div>
                    ) : undefined
                  }
                  tz={tz}
                  onOpenDetail={(id) => setDetailOpenId(id)}
                />
              </>
            )}
          </section>

          {/* 3. Relationship Warmth / Review Card (Non-KPI reflection) */}
          <RelationshipWarmthCard
            warmth={warmth}
            partnerNickname={partnerNickname}
            collapsed={warmthCollapsed}
            onToggleCollapsed={toggleWarmthCollapsed}
          />
        </>
      )}

      <IntimacyRequestDetailModal
        request={detailRequest}
        direction={detailRequest?.direction ?? (tab === 'sent' ? 'sent' : 'received')}
        onOpenPlans={(planId) => {
          setFocusPlanId(planId ?? null);
          setTab('plans');
        }}
        onClose={() => setDetailOpenId(null)}
        onResponded={() => {
          setDetailOpenId(null);
          void refetch();
        }}
        onViewScript={onViewScript}
      />
    </div>
  );
};

interface SegmentedTabProps {
  active: boolean;
  onClick: () => void;
  label: string;
  ariaLabel: string;
  count?: number;
  hasAlertDot?: boolean;
}

function SegmentedTab({ active, onClick, label, ariaLabel, count, hasAlertDot }: SegmentedTabProps) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={ariaLabel}
      onClick={onClick}
      className={`flex items-center justify-center gap-1 px-2 py-2 rounded-lg text-xs sm:text-sm whitespace-nowrap min-w-0 transition-all ${
        active
          ? 'bg-white text-petal-ink font-medium shadow-soft'
          : 'text-petal-muted hover:text-petal-ink'
      }`}
    >
      <span className="truncate">{label}</span>
      {count !== undefined && (
        <span
          className={`text-[11px] tabular-nums ${
            active ? 'text-petal-ink-soft font-semibold' : 'text-petal-muted'
          }`}
        >
          {count}
        </span>
      )}
      {hasAlertDot && (
        <span
          className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
          aria-hidden="true"
        />
      )}
    </button>
  );
}

function FilterPill({
  active,
  onClick,
  label,
  badge,
  testId,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  badge?: number;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      data-testid={testId}
      className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs whitespace-nowrap transition-colors border ${
        active
          ? 'bg-petal-ink text-petal-cream border-petal-ink font-medium'
          : 'bg-petal-cream-2/40 text-petal-ink-soft border-petal-rule-soft hover:bg-petal-cream-2'
      }`}
    >
      <span>{label}</span>
      {badge !== undefined && (
        <span
          className={`text-[10px] px-1.5 py-0.2 rounded-full tabular-nums ${
            active ? 'bg-petal-cream/20 text-petal-cream' : 'bg-amber-100 text-amber-800 font-medium'
          }`}
        >
          {badge}
        </span>
      )}
    </button>
  );
}

function StatsDashboardCard({
  stats,
  nudge,
  collapsed,
  onToggleCollapsed,
  onSendNudgeEmail,
  sendingEmail,
  feedback,
}: {
  stats: IntimacyRequestStats | null;
  nudge: IntimacyRequestNudge | null;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSendNudgeEmail?: () => void;
  sendingEmail?: boolean;
  feedback?: FeedbackState | null;
}) {
  if (!stats) {
    return null;
  }

  const metrics = computeDashboardMetrics(stats);
  const rateText =
    metrics.acceptanceRate !== null
      ? tr(`接受率 ${metrics.acceptanceRate}%`, `${metrics.acceptanceRate}% accepted`)
      : tr('尚無已回覆邀請', 'No replies yet');

  return (
    <section
      className="bg-white rounded-2xl border border-petal-rule-soft shadow-soft p-4 sm:p-5"
      data-testid="intimacy-stats-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex items-baseline gap-2 flex-wrap">
          <h3 className="text-sm font-semibold text-petal-ink">{tr('邀請統計', 'Invitation stats')}</h3>
          {collapsed && (
            <span className="text-xs text-petal-muted truncate" data-testid="stats-collapsed-summary">
              {tr(
                `近 30 天 · 已接受 ${metrics.accepted} · 待回應 ${metrics.pending} · ${rateText}`,
                `Last 30d · ${metrics.accepted} accepted · ${metrics.pending} pending · ${rateText}`,
              )}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          data-testid="stats-collapse-toggle"
          className="inline-flex items-center gap-1 text-xs text-petal-muted hover:text-petal-ink px-2 py-1 -mr-1 rounded-lg hover:bg-petal-cream-2/50 transition-colors shrink-0"
        >
          <span>{collapsed ? tr('展開', 'Expand') : tr('收合', 'Collapse')}</span>
          {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
        </button>
      </div>

      {!collapsed && (
        <div className="mt-3" data-testid="stats-expanded-body">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl bg-petal-cream-2/40 px-3 py-2.5">
              <div className="text-2xl font-semibold tabular-nums text-green-700 leading-tight" data-testid="stat-accepted-count">
                {metrics.accepted}
              </div>
              <div className="text-xs text-petal-muted mt-0.5">{tr('已接受', 'Accepted')}</div>
            </div>
            <div className="rounded-xl bg-petal-cream-2/40 px-3 py-2.5">
              <div className="text-2xl font-semibold tabular-nums text-amber-700 leading-tight" data-testid="stat-pending-count">
                {metrics.pending}
              </div>
              <div className="text-xs text-petal-muted mt-0.5">{tr('待回應', 'Pending')}</div>
            </div>
            <div className="rounded-xl bg-petal-cream-2/40 px-3 py-2.5">
              <div className="text-2xl font-semibold tabular-nums text-petal-ink-soft leading-tight" data-testid="stat-declined-count">
                {metrics.declined}
              </div>
              <div className="text-xs text-petal-muted mt-0.5">{tr('已婉拒', 'Declined')}</div>
            </div>
          </div>

          <div className="mt-3 pt-2.5 border-t border-petal-rule-soft flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-petal-muted">
            <span>
              {tr(`最近 30 天 · 共 ${metrics.total} 次邀請`, `Last 30 days · ${metrics.total} invitations`)}
            </span>
            <span
              className="font-medium text-petal-ink-soft"
              title={tr('接受率 = 已接受 ÷ 已回覆邀請', 'Acceptance rate = Accepted ÷ Replied invitations')}
              data-testid="stat-acceptance-rate"
            >
              {rateText}
            </span>
          </div>

          {nudge?.shouldNudge && nudge.message && (
            <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3.5">
              <h4 className="text-xs font-semibold text-amber-800 mb-1.5">{tr('貼心提醒', 'A gentle reminder')}</h4>
              <p className="text-xs leading-relaxed text-amber-900">{nudge.message}</p>
              {onSendNudgeEmail && (
                <div className="mt-3 flex flex-col sm:flex-row sm:items-center gap-2.5">
                  <button
                    type="button"
                    onClick={onSendNudgeEmail}
                    disabled={sendingEmail}
                    className={`inline-flex items-center justify-center rounded-md px-4 py-1.5 font-display italic text-xs transition-colors focus:outline-none ${
                      sendingEmail
                        ? 'bg-petal-cream-2 text-petal-muted cursor-not-allowed'
                        : 'bg-petal-ink text-petal-cream hover:bg-pink-700'
                    }`}
                  >
                    {sendingEmail
                      ? tr('寄送中…', 'Sending…')
                      : tr('寄送提醒信給伴侶 →', 'Send your partner a reminder email →')}
                  </button>
                  {feedback && (
                    <span className={`text-xs ${feedback.type === 'success' ? 'text-green-700' : 'text-red-700'}`}>
                      {feedback.message}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function RelationshipWarmthCard({
  warmth,
  partnerNickname,
  collapsed,
  onToggleCollapsed,
}: {
  warmth: RelationshipWarmth;
  partnerNickname?: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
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
      </div>

      {!collapsed && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-3.5" data-testid="warmth-grid">
          {/* 1. 本月一起完成了幾次約會 */}
          <div className="rounded-xl bg-petal-cream-2/40 p-3.5" data-testid="warmth-dates-month">
            <div className="text-[11px] text-petal-muted">{tr('本月一起完成的約會', 'Dates together this month')}</div>
            <div className="mt-1 flex items-baseline gap-1">
              <span className="text-xl font-semibold tabular-nums text-petal-ink">{warmth.datesThisMonth}</span>
              <span className="text-xs text-petal-muted">{tr('次', 'times')}</span>
            </div>
            <p className="mt-1 text-xs text-petal-ink-soft leading-relaxed">
              {warmth.datesThisMonth > 0
                ? tr('謝謝你們為彼此留出專心相處的時間', 'Thank you for making space just for the two of you')
                : tr('本月還沒安排約會，隨時都可以輕鬆起頭', 'No dates logged this month yet — start whenever it feels right')}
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
      )}
    </section>
  );
}

function RequestList({
  items,
  totalInTab,
  isFiltered,
  onResetFilters,
  emptyText,
  emptyAction,
  tz,
  onOpenDetail,
}: {
  items: IntimacyRequest[];
  totalInTab: number;
  isFiltered: boolean;
  onResetFilters: () => void;
  emptyText: string;
  emptyAction?: React.ReactNode;
  tz: string;
  onOpenDetail: (id: string) => void;
}) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  if (totalInTab === 0) {
    return (
      <div className="py-6 text-center" data-testid="intimacy-empty-state">
        <div className="text-gray-500 text-sm font-display italic">{emptyText}</div>
        {emptyAction}
      </div>
    );
  }

  if (items.length === 0 && isFiltered) {
    return (
      <div className="py-8 text-center space-y-2.5" data-testid="intimacy-filter-empty">
        <p className="text-sm text-petal-muted">{tr('找不到符合條件的邀請', 'No invitations match your filter')}</p>
        <button
          type="button"
          onClick={onResetFilters}
          className="inline-flex items-center px-3.5 py-1.5 rounded-full border border-petal-rule text-xs font-medium text-petal-ink hover:bg-petal-cream-2 transition-colors"
        >
          {tr('清除篩選條件', 'Clear filters')}
        </button>
      </div>
    );
  }

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <ul className="space-y-2.5" role="tabpanel">
      {items.map((it) => {
        const hasAlternative = !!(it.alternativeContent || it.alternativeScheduledTime);
        const isLong = needsMessageTruncation(it.messageContent);
        const isExpanded = Boolean(expandedIds[it.id]);

        const primaryLabel = it.scheduledTime
          ? formatDateTime(it.scheduledTime, tz)
          : it.requestType === 'negotiation'
            ? tr('💬 替代方案協商', '💬 Talk about alternatives')
            : tr('即時邀請', 'Right now');

        return (
          <li key={it.id}>
            <div
              role="button"
              tabIndex={0}
              onClick={() => onOpenDetail(it.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpenDetail(it.id);
                }
              }}
              data-testid="intimacy-card"
              className="w-full text-left rounded-xl border border-petal-rule-soft bg-petal-cream-2/40 hover:bg-petal-cream-2 p-4 transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-petal-rose-deep/40"
            >
              {/* Row 1: Bold primary date/anchor + unified top-right Status Badge */}
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex items-center gap-1.5">
                  {it.scheduledTime && (
                    <Calendar className="w-4 h-4 text-petal-rose-deep shrink-0" aria-hidden="true" />
                  )}
                  <span className="font-semibold text-[15px] text-petal-ink leading-snug truncate">
                    {primaryLabel}
                  </span>
                </div>
                <span
                  data-testid="intimacy-status-badge"
                  className={`text-xs font-medium whitespace-nowrap flex-shrink-0 px-2.5 py-0.5 rounded-full ${intimacyStatusBadgeClass(it.status, it.requestType)}`}
                >
                  {intimacyStatusLabel(it.status, it.requestType)}
                </span>
              </div>

              {/* Negotiation tag when scheduledTime is already occupying the primary title */}
              {it.requestType === 'negotiation' && it.scheduledTime && (
                <div className="mt-1 text-xs text-petal-rose-deep">
                  {tr('💬 替代方案協商', '💬 Talk about alternatives')}
                </div>
              )}

              {/* Row 2: 2–3 line message preview with inline expand/collapse for long text */}
              {it.messageContent && (
                <div className="mt-2">
                  <p
                    className={`text-sm text-petal-ink-soft leading-relaxed break-words whitespace-pre-line ${
                      isLong && !isExpanded ? 'line-clamp-3' : ''
                    }`}
                  >
                    {it.messageContent}
                  </p>
                  {isLong && (
                    <button
                      type="button"
                      data-testid="intimacy-card-expand-toggle"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleExpand(it.id);
                      }}
                      className="mt-1 text-xs font-medium text-petal-rose-deep hover:underline underline-offset-2"
                    >
                      {isExpanded ? tr('收合內容', 'Show less') : tr('展開全文', 'Show more')}
                    </button>
                  )}
                </div>
              )}

              {/* Row 3: Lower-weight script label & alternative tag */}
              {(it.scriptTitle || hasAlternative) && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {it.scriptTitle && (
                    <span
                      className="text-xs text-petal-muted"
                      data-testid="request-row-script"
                    >
                      {tr('🎭 劇本・', '🎭 Script · ')}
                      {it.scriptTitle}
                    </span>
                  )}
                  {hasAlternative && (
                    <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-petal-rose-soft text-petal-rose-deep">
                      {tr('對方提了替代方式', 'They suggested an alternative')}
                      {it.alternativeScheduledTime && (
                        <>
                          {' '}
                          {tr('· 改到', '· Moved to')} {formatDateTime(it.alternativeScheduledTime, tz)}
                        </>
                      )}
                    </span>
                  )}
                </div>
              )}

              {/* Row 4: Lowest-weight footer with sent date + View details */}
              <div className="mt-3 pt-2.5 border-t border-petal-rule-soft flex items-center justify-between gap-2 text-xs">
                <span className="text-petal-muted">
                  {formatDate(it.createdAt, tz, { withWeekday: false })} {tr('發送', 'sent')}
                </span>
                <span className="inline-flex items-center gap-0.5 font-medium text-petal-rose-deep">
                  {tr('查看完整邀請', 'View full invite')}
                  <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                </span>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export default IntimacyRequestsHistory;
