import React, { useEffect, useMemo } from 'react';
import { TrendingUp, BookOpen, BookMarked, ChevronRight } from 'lucide-react';
import { AchievementsView } from './AchievementsView';
import EventAnalytics from './EventAnalytics';
import SoloModeGate from './SoloModeGate';
import InfoHint from './InfoHint';
import RelationshipWarmthCard from './RelationshipWarmthCard';
import type { AuthState, IntimateRecord } from '../App';
import { tr } from '../i18n/tr';
import apiService, { type IntimacyRequest } from '../services/api';
import { useCachedQuery } from '../services/queryCache';
import { useTimezone } from '../contexts/TimezoneContext';
import { computeRelationshipWarmth } from '../utils/intimacyHistory';

interface GrowViewProps {
  authState: AuthState;
  intimateRecords?: IntimateRecord[];
  partnerNickname?: string;
  onInvitePartner: () => void;
  onNavigate: (view: string) => void;
  /** Opens the intimacy request modal directly on the Date (浪漫約會) category. */
  onPlanDate?: () => void;
  /** Incremented whenever a new invitation is sent so warmth refreshes immediately. */
  intimacyRefreshKey?: number;
}

const EMPTY_REQUESTS: IntimacyRequest[] = [];
const EMPTY_RECORDS: IntimateRecord[] = [];

// 真實故事 teaser — static, non-fetching (matches the other teaser cards); the
// real StoriesView is still its own full-screen destination.
const StoriesTeaserCard: React.FC<{ onGoToStories: () => void }> = ({ onGoToStories }) => (
  <button
    type="button"
    onClick={onGoToStories}
    data-testid="grow-stories-entry"
    className="w-full flex items-center gap-3 bg-white border border-petal-rule rounded-2xl px-4 py-3.5 text-left hover:border-petal-ink transition-colors"
  >
    <BookOpen className="w-4 h-4 text-petal-rose-deep shrink-0" strokeWidth={1.5} />
    <span className="min-w-0 flex-1">
      <span className="block font-display text-sm text-petal-ink">{tr('真實故事', 'Real stories')}</span>
      <span className="block font-body text-[11px] text-petal-muted">{tr('看看其他伴侶怎麼做到的', 'See how other couples made it work')}</span>
    </span>
    <ChevronRight className="w-4 h-4 text-petal-muted shrink-0" strokeWidth={1.5} />
  </button>
);

// 關係解方手冊 entry — public content, so like 真實故事 it sits above the
// pairing gate (solo users can read and save Playbooks too).
const PlaybooksTeaserCard: React.FC<{ onOpen: () => void }> = ({ onOpen }) => (
  <button
    type="button"
    onClick={onOpen}
    data-testid="grow-playbooks-entry"
    className="w-full flex items-center gap-3 bg-white border border-petal-rule rounded-2xl px-4 py-3.5 text-left hover:border-petal-ink transition-colors"
  >
    <BookMarked className="w-4 h-4 text-petal-rose-deep shrink-0" strokeWidth={1.5} />
    <span className="min-w-0 flex-1">
      <span className="block font-display text-sm text-petal-ink">{tr('關係解方手冊', 'Relationship Playbook')}</span>
      <span className="block font-body text-[11px] text-petal-muted">{tr('常卡住的 8 種循環，和可以直接說出口的話', '8 patterns couples get stuck in, and words you can actually say')}</span>
    </span>
    <ChevronRight className="w-4 h-4 text-petal-muted shrink-0" strokeWidth={1.5} />
  </button>
);

// 🌱 成長 — relationship warmth review (RelationshipWarmthCard), stats/badges
// (AchievementsView), the AI-detected communication pattern + KPIs/charts
// (EventAnalytics), and teasers into Playbooks & 真實故事.
const GrowView: React.FC<GrowViewProps> = ({
  authState,
  intimateRecords,
  partnerNickname,
  onInvitePartner,
  onNavigate,
  onPlanDate,
  intimacyRefreshKey = 0,
}) => {
  const meId = authState.user?.id || '';
  const meNickname = authState.user?.nickname || '';
  const tz = useTimezone();

  const invitationsQuery = useCachedQuery<IntimacyRequest[]>(
    authState.isAuthenticated && authState.partnerConnected && meId
      ? `/intimacy-requests|grow|${meId}`
      : null,
    () => apiService.getIntimacyRequests(),
  );

  const refetchInvitations = invitationsQuery.refetch;
  useEffect(() => {
    if (intimacyRefreshKey > 0) {
      void refetchInvitations();
    }
  }, [intimacyRefreshKey, refetchInvitations]);

  const items = invitationsQuery.data ?? EMPTY_REQUESTS;
  const records = intimateRecords ?? EMPTY_RECORDS;

  const warmth = useMemo(
    () =>
      computeRelationshipWarmth({
        items,
        records,
        meId,
        meNickname,
        tz,
      }),
    [items, records, meId, meNickname, tz],
  );

  if (!authState.isAuthenticated) {
    return (
      <div className="max-w-2xl mx-auto p-6 text-center text-petal-ink-soft">
        <h2 className="text-2xl font-serif text-petal-ink mb-2">{tr('成長', 'Grow')}</h2>
        <p>{tr('請先登入才能使用此功能。', 'Please sign in to use this feature.')}</p>
      </div>
    );
  }

  // 真實故事 is explicitly solo-friendly (you can read and publish without a
  // partner), so its entry card sits ABOVE the pairing gate — gating the only
  // way into it would make a solo-usable feature unreachable from the nav.
  const storiesCard = (
    <div className="space-y-2">
      <PlaybooksTeaserCard onOpen={() => onNavigate('playbooks')} />
      <StoriesTeaserCard onGoToStories={() => onNavigate('stories')} />
    </div>
  );

  if (!authState.partnerConnected) {
    return (
      <>
        <div className="max-w-2xl mx-auto px-4 md:px-6 pt-4">{storiesCard}</div>
        <SoloModeGate
          icon={TrendingUp}
          title={tr("配對後，看見你們的成長", 'Pair up to see how you grow')}
          valueLine={tr("配對之後，這裡會累積你們的統計、AI 觀察到的溝通模式，以及一起達成的里程碑。", 'Once you\'re paired, your stats, the communication patterns AI notices, and milestones you reach together will build up here.')}
          onInvite={onInvitePartner}
          alternatives={[
            {
              label: tr('讀關係解方手冊', 'Read the Relationship Playbook'),
              desc: tr('看懂常卡住的循環，拿到可以直接說出口的話。', 'Understand the cycles couples get stuck in and get words you can actually say.'),
              onClick: () => onNavigate('playbooks'),
            },
            {
              label: tr('逛逛真實故事', 'Browse real stories'),
              desc: tr('看看其他伴侶怎麼把關係經營得更好。', 'See how other couples nurture their relationships.'),
              onClick: () => onNavigate('stories'),
            },
          ]}
        />
      </>
    );
  }

  // Personal first: relationship warmth, your own numbers, and the AI's
  // observation are what make this tab worth opening; static reading lives below.
  return (
    <div className="max-w-4xl mx-auto p-4 md:p-6 space-y-6">
      <header className="flex items-center gap-2">
        <h1 className="font-display text-2xl md:text-3xl font-light tracking-tight text-petal-ink">
          {tr('我們正在', 'We are ')}<span className="text-pink-600">{tr('成長', 'growing')}</span>
        </h1>
        <InfoHint viewId="grow" />
      </header>

      <RelationshipWarmthCard
        warmth={warmth}
        partnerNickname={partnerNickname}
        onPlanDate={onPlanDate}
        onOpenHistory={() => onNavigate('intimacy-history')}
      />

      <EventAnalytics />
      <AchievementsView />

      <section className="space-y-3 pt-2" data-testid="grow-reading-section">
        <h2 className="font-body text-[11px] font-medium uppercase tracking-[0.16em] text-petal-muted">
          {tr('延伸閱讀', 'Further reading')}
        </h2>
        {storiesCard}
      </section>
    </div>
  );
};

export default GrowView;
