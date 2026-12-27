import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Heart, Clock, Send, Sparkles, X, RefreshCw, Wand2, ThumbsUp, ThumbsDown, Check, ChevronDown, ChevronUp, ArrowDownUp, Search, Store, MapPin, Calendar } from 'lucide-react';
import { apiService } from '../services/api';
import type {
  IntimacyTemplate,
  MarketplaceScript,
  RoleplayMessageSuggestion,
  EventRecord,
  ReconciliationIntensity,
  ReconciliationOpener,
  AlternativePlan,
} from '../services/api';
import { conflictPhraseTiers } from '../data/conflictSteps';
import { useScrollLock } from '../hooks/useScrollLock';
import { useTimezone } from '../contexts/TimezoneContext';
import { formatDateTime, localInputToIsoInTz } from '../utils/datetime';
import { getTimezoneShortLabel } from '../utils/timezone-options';
import { tr } from '../i18n/tr';
import { thumbSrc } from '../utils/script';
import { useAlternativePlanSamples } from '../data/alternativePlanSamples';
import { useCachedQuery, userKey } from '../services/queryCache';
import StarRating from './StarRating';

// Minimal shape we need from a roleplay script — structurally satisfied by both
// the built-in defaults and custom/marketplace scripts passed in from App.
export interface FormScript {
  id: string;
  title: string;
  category: 'romantic' | 'adventurous' | 'school' | 'bold';
  scenario: string;
  script: string;
  image?: string;
  tags?: string[];
  duration?: string;
  /** ISO creation time — custom / marketplace scripts only; drives 最新優先 sort. */
  createdAt?: string;
  /** Picked straight from 創作市集 (not owned / favorited) — analytics only. */
  fromMarketplace?: boolean;
}

interface IntimacyRequestFormProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  // Scripts the couple owns (built-in defaults + custom). Marketplace favorites
  // are loaded lazily inside the form when the roleplay branch is opened.
  scripts?: FormScript[];
  /** 替代方案協商: open a script in 角色扮演 (closes the modal). */
  onViewScript?: (title: string) => void;
  /** 替代方案協商: open the 共同方案 tab (closes the modal). */
  onOpenPlans?: () => void;
  /** Open straight on this invitation type (e.g. 'negotiation' from 關係解方手冊). */
  initialCategory?: string | null;
}

type Step = 'category' | 'script' | 'aimsg' | 'reconcile' | 'guidance' | 'template' | 'customize' | 'confirm';

// Short labels for the compact progress bar ("2/5 選擇劇本").
const STEP_LABEL: Record<Step, string> = {
  category: tr('選擇類型', 'Type'),
  script: tr('選擇劇本', 'Script'),
  aimsg: tr('挑選訊息', 'Message'),
  reconcile: tr('選擇事件', 'Event'),
  guidance: tr('挑選步驟', 'Steps'),
  template: tr('選擇範本', 'Template'),
  customize: tr('編輯訊息', 'Edit'),
  confirm: tr('確認發送', 'Confirm'),
};

type ScriptSort = 'newest' | 'oldest';
type ScriptSource = 'mine' | 'marketplace';
type MarketSort = 'rating' | 'recent' | 'popular';

// One page of 創作市集 in the picker; search covers the rest.
const MARKET_PAGE = 60;
const EMPTY_MARKET: MarketplaceScript[] = [];

const toFormScript = (m: MarketplaceScript, fromMarketplace: boolean): FormScript => ({
  id: m.id,
  title: m.title,
  category: m.category,
  scenario: m.scenario,
  script: m.script,
  image: m.thumbnailUrl ?? undefined,
  tags: m.tags,
  duration: m.duration,
  createdAt: m.createdAt,
  fromMarketplace,
});

// Newest-created first by default. Built-in scripts have no createdAt, so they
// sort after every dated (custom / marketplace) script and keep their order.
function sortScripts(list: FormScript[], order: ScriptSort): FormScript[] {
  const time = (s: FormScript) => {
    const t = s.createdAt ? new Date(s.createdAt).getTime() : NaN;
    return Number.isNaN(t) ? null : t;
  };
  return list
    .map((s, i) => ({ s, i, t: time(s) }))
    .sort((a, b) => {
      if (a.t === null && b.t === null) return a.i - b.i;
      if (a.t === null) return order === 'newest' ? 1 : -1;
      if (b.t === null) return order === 'newest' ? -1 : 1;
      return order === 'newest' ? b.t - a.t : a.t - b.t;
    })
    .map((x) => x.s);
}

// Reconciliation intensity levels (low → high). The goal is a neutral, face-
// saving opener for someone who can't yet bring themselves to apologize.
const RECONCILE_INTENSITIES: {
  key: ReconciliationIntensity;
  label: string;
  emoji: string;
  desc: string;
  dot: string;
}[] = [
  { key: 'goodwill', label: tr('先釋出善意', 'Extend goodwill first'), emoji: '🌱', desc: tr('還沒準備好談，先為這件事遞出一個小台階', 'Not ready to talk yet, but offer a small olive branch on this'), dot: 'bg-green-400' },
  { key: 'reflect', label: tr('各退一步', 'Meet halfway'), emoji: '🤝', desc: tr('就事論事，我也有需要調整的地方', 'Stick to the issue; I have things to adjust too'), dot: 'bg-amber-400' },
  { key: 'talk', label: tr('想好好談談', 'Let\'s really talk'), emoji: '💬', desc: tr('說出受傷、守住界線，也邀請好好溝通', 'Say what hurt, hold your line, and invite a real talk'), dot: 'bg-rose-500' },
];

const SCRIPT_CATEGORY_TABS: { id: 'all' | FormScript['category']; label: string; icon: string }[] = [
  { id: 'all', label: tr('全部', 'All'), icon: '🌟' },
  { id: 'romantic', label: tr('浪漫', 'Romantic'), icon: '💕' },
  { id: 'adventurous', label: tr('冒險', 'Adventurous'), icon: '🔥' },
  { id: 'school', label: tr('校園', 'School'), icon: '🏫' },
  { id: 'bold', label: tr('大膽', 'Bold'), icon: '🧨' },
];

// Visual intensity for each AI suggestion level (low → high).
const LEVEL_STYLE: Record<string, { dot: string; chip: string }> = {
  normal: { dot: 'bg-green-400', chip: 'bg-green-50 text-green-700 border-green-200' },
  mild: { dot: 'bg-lime-400', chip: 'bg-lime-50 text-lime-700 border-lime-200' },
  moderate: { dot: 'bg-amber-400', chip: 'bg-amber-50 text-amber-700 border-amber-200' },
  explicit: { dot: 'bg-orange-500', chip: 'bg-orange-50 text-orange-700 border-orange-200' },
  intense: { dot: 'bg-rose-600', chip: 'bg-rose-50 text-rose-700 border-rose-200' },
};

// 替代方案協商 — invites a conversation, not a specific act.
const NEGOTIATION_DESCRIPTION = tr(
  '想和伴侶討論，當原本期待的親密互動暫時無法實現時，有沒有其他雙方都喜歡、也都願意參與的方式？',
  'Talk with your partner: when the intimacy you hoped for can\'t happen right now, what else would you both enjoy and want to do?',
);

const NEGOTIATION_STARTER = tr(
  '我想跟你聊聊我們的親密時光。當我們原本期待的方式暫時沒辦法的時候，有沒有其他我們都喜歡、也都願意的方式？我想先說說我的需要：',
  'I\'d like to talk about our intimacy. When what we hoped for can\'t happen right now, is there another way we\'d both enjoy and want? Here\'s what I need:',
);

const DATE_THEMES: { key: string; emoji: string; label: string; starter: string }[] = [
  { key: 'dinner', emoji: '🍽️', label: tr('吃頓好料', 'Dinner date'), starter: tr('想約你一起去吃頓好料，好好放鬆聊聊天～', 'Would love to take you out for a great meal and unhurried conversation.') },
  { key: 'movie', emoji: '🎬', label: tr('電影時光', 'Movie night'), starter: tr('想找一部我們都想看的電影，窩在一起度過兩個人的晚上。', 'Let\'s pick a movie we both want to see and spend a cozy evening together.') },
  { key: 'walk', emoji: '🚶', label: tr('散步兜風', 'Evening walk'), starter: tr('最近好想跟你慢慢散步吹吹風，不用趕時間，單純待在一起。', 'I\'d love to go for a slow walk with you — no rush, just time together.') },
  { key: 'home', emoji: '🏠', label: tr('在家約會', 'Date at home'), starter: tr('今晚想在家裡來場專屬我們的小約會，點喜歡的飲料、放音樂一起放鬆。', 'Let\'s have a cozy date night at home with good music and our favorite drinks.') },
  { key: 'cafe', emoji: '☕', label: tr('咖啡甜點', 'Cafe & dessert'), starter: tr('找間安靜舒服的咖啡廳，一起喝咖啡吃甜點，把下午留給彼此。', 'Let\'s find a quiet cafe for coffee and dessert and keep the afternoon just for us.') },
  { key: 'trip', emoji: '🧳', label: tr('一日小旅行', 'Day trip'), starter: tr('想安排一趟輕鬆的小旅行，換個風景、創造新的共同回憶！', 'Let\'s plan a relaxed day trip, enjoy a change of scenery, and make new memories together!') },
];

// One plan in the 替代方案協商 picker: tick to attach, peek at its script.
const PlanOption: React.FC<{
  testId: string;
  checked: boolean;
  onToggle: () => void;
  title: string;
  scriptTitle?: string | null;
  interaction?: string | null;
  badge: string;
  onViewScript?: (title: string) => void;
}> = ({ testId, checked, onToggle, title, scriptTitle, interaction, badge, onViewScript }) => (
  // A <label> so the whole card toggles; the 查看劇本 button inside doesn't.
  <label
    data-testid={testId}
    className={`flex items-start gap-2 p-3 rounded-lg border cursor-pointer transition-colors ${
      checked ? 'border-pink-400 bg-pink-50' : 'border-gray-200 hover:border-pink-200'
    }`}
  >
    <input type="checkbox" checked={checked} onChange={onToggle} className="mt-1" />
    <div className="min-w-0 flex-1">
      <span className="block text-sm font-medium text-gray-900 break-words">{title}</span>
      {scriptTitle && (
        <div className="text-xs text-pink-600 flex flex-wrap items-center gap-x-2">
          <span>{tr('🎭 劇本《', '🎭 Script “')}{scriptTitle}{tr('》', '”')}</span>
          {onViewScript && (
            <button
              type="button"
              data-testid="negotiation-view-script"
              onClick={(e) => {
                e.preventDefault(); // stay a link, not a toggle
                onViewScript(scriptTitle);
              }}
              className="underline underline-offset-2 hover:text-pink-700"
            >
              {tr('查看劇本', 'View script')}
            </button>
          )}
        </div>
      )}
      {interaction && <p className="text-xs text-gray-600 line-clamp-2">{interaction}</p>}
      <p className="text-[11px] text-gray-500 mt-0.5">{badge}</p>
    </div>
  </label>
);

const IntimacyRequestForm: React.FC<IntimacyRequestFormProps> = ({
  isOpen,
  onClose,
  onSuccess,
  scripts = [],
  onViewScript,
  onOpenPlans,
  initialCategory,
}) => {
  const [currentStep, setCurrentStep] = useState<Step>('category');
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [selectedTemplate, setSelectedTemplate] = useState<IntimacyTemplate | null>(null);
  const [customMessage, setCustomMessage] = useState('');
  const [requestType, setRequestType] = useState<'intimate' | 'scheduled'>('intimate');
  const [scheduledTime, setScheduledTime] = useState('');
  const [templates, setTemplates] = useState<IntimacyTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Roleplay branch state
  const [scriptCategory, setScriptCategory] = useState<'all' | FormScript['category']>('all');
  const [scriptTag, setScriptTag] = useState<string | null>(null);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [scriptSort, setScriptSort] = useState<ScriptSort>('newest');
  const [favoriteScripts, setFavoriteScripts] = useState<FormScript[]>([]);
  // 我的劇本 (defaults + custom + favorites) or browse all of 創作市集 directly,
  // so a marketplace script doesn't have to be favorited before it can be sent.
  const [scriptSource, setScriptSource] = useState<ScriptSource>('mine');
  const [marketSort, setMarketSort] = useState<MarketSort>('rating');
  const [marketQuery, setMarketQuery] = useState('');
  const [debouncedMarketQuery, setDebouncedMarketQuery] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebouncedMarketQuery(marketQuery.trim()), 350);
    return () => clearTimeout(t);
  }, [marketQuery]);
  const [selectedScript, setSelectedScript] = useState<FormScript | null>(null);
  const [aiSummary, setAiSummary] = useState('');
  const [aiMessages, setAiMessages] = useState<RoleplayMessageSuggestion[]>([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [selectedAiLevel, setSelectedAiLevel] = useState<string | null>(null);
  const [feedbackGiven, setFeedbackGiven] = useState<Record<string, 'up' | 'down'>>({});
  const [downOpenLevel, setDownOpenLevel] = useState<string | null>(null);
  const [downText, setDownText] = useState('');

  // Reconciliation branch state
  const [reconcileEvents, setReconcileEvents] = useState<EventRecord[]>([]);
  const [reconcileEventsLoading, setReconcileEventsLoading] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [reconcileIntensity, setReconcileIntensity] = useState<ReconciliationIntensity | null>(null);
  const [reconcileOpeners, setReconcileOpeners] = useState<ReconciliationOpener[]>([]);
  const [reconcileLoading, setReconcileLoading] = useState(false);

  // Guidance branch state — set of selected phrase keys (`${tier.key}-${i}`)
  // from the 8-step "當我情緒上來時，你可以這樣接住我" guide.
  const [guidanceSelected, setGuidanceSelected] = useState<Set<string>>(new Set());

  // Date branch state (浪漫約會)
  const [dateTheme, setDateTheme] = useState('');
  const [dateLocation, setDateLocation] = useState('');

  // 替代方案協商: the couple's live shared plans, and the ones picked to discuss.
  const [negotiationPlans, setNegotiationPlans] = useState<AlternativePlan[] | null>(null);
  const [negotiationPlansError, setNegotiationPlansError] = useState<string | null>(null);
  const [linkedPlanIds, setLinkedPlanIds] = useState<string[]>([]);
  // 示範方案 picked in the modal; each becomes a plan the sender proposes on send.
  const planSamples = useAlternativePlanSamples();
  const [linkedSampleIds, setLinkedSampleIds] = useState<string[]>([]);

  const tz = useTimezone();

  const categories = [
    { id: 'date', name: tr('浪漫約會', 'Date night'), emoji: '🍷', description: tr('安排專屬兩人的約會：選好時間、地點與行程內容，完成後會計入本月約會紀錄', 'Plan a date for two: set the time, place, and plan — completed dates count toward your monthly dates') },
    { id: 'compliment', name: tr('甜蜜讚美', 'Sweet compliment'), emoji: '💕', description: tr('發送溫馨的讚美和愛意給伴侶', 'Send your partner warm compliments and love') },
    { id: 'reconciliation', name: tr('真心和解', 'Make up for real'), emoji: '🤝', description: tr('冷戰／吵架後，AI 幫你想一句中性、給台階的破冰開場白', 'After a cold war or a fight, AI helps you find a neutral opener that offers a way back') },
    { id: 'guidance', name: tr('情緒指引', 'Emotion guide'), emoji: '🧭', description: tr('把「當我情緒上來時，你可以這樣接住我」的指引挑幾句傳給對方', 'Pick a few lines from "when my feelings rise, here\'s how you can hold me" and send them') },
    { id: 'negotiation', name: tr('替代方案協商', 'Talk about alternatives'), emoji: '💬', description: NEGOTIATION_DESCRIPTION },
    { id: 'roleplay', name: tr('角色扮演', 'Role play'), emoji: '🎭', description: tr('選擇你們的劇本，AI 幫你想 5 句入戲開場邀請', 'Pick your script, and AI suggests 5 in-character opening invitations') },
    { id: 'custom', name: tr('自訂訊息', 'Custom message'), emoji: '✨', description: tr('完全客製化你的親密邀請', 'Fully customize your intimacy invitation') },
  ];

  const isDate = selectedCategory === 'date';

  const isRoleplay = selectedCategory === 'roleplay';

  const isReconciliation = selectedCategory === 'reconciliation';

  const isGuidance = selectedCategory === 'guidance';

  const isNegotiation = selectedCategory === 'negotiation';

  const flowSteps: Step[] = isRoleplay
    ? ['category', 'script', 'aimsg', 'customize', 'confirm']
    : isReconciliation
    ? ['category', 'reconcile', 'customize', 'confirm']
    : isGuidance
    ? ['category', 'guidance', 'customize', 'confirm']
    : selectedCategory === 'custom' || isNegotiation || isDate
    ? ['category', 'customize', 'confirm']
    : ['category', 'template', 'customize', 'confirm'];

  // Owned scripts = defaults + custom (props) + marketplace favorites, de-duped.
  const ownedScripts = useMemo(() => {
    const map = new Map<string, FormScript>();
    for (const s of [...scripts, ...favoriteScripts]) {
      if (s && s.id && !map.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values());
  }, [scripts, favoriteScripts]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const s of ownedScripts) for (const t of s.tags || []) set.add(t);
    return Array.from(set);
  }, [ownedScripts]);

  const filteredScripts = useMemo(
    () =>
      sortScripts(
        ownedScripts.filter(
          (s) =>
            (scriptCategory === 'all' || s.category === scriptCategory) &&
            (!scriptTag || (s.tags || []).includes(scriptTag)),
        ),
        scriptSort,
      ),
    [ownedScripts, scriptCategory, scriptTag, scriptSort],
  );

  // 創作市集 list — fetched only while that source is on screen, cached so
  // flipping between the two sources (or 返回選劇本) paints instantly. The server
  // already hides 18+ scripts unless the viewer opted in.
  const marketplace = useCachedQuery<MarketplaceScript[]>(
    isOpen && currentStep === 'script' && scriptSource === 'marketplace'
      ? userKey('/marketplace', 'invite-picker', marketSort, scriptCategory, debouncedMarketQuery)
      : null,
    () =>
      apiService.getMarketplaceScripts({
        sort: marketSort,
        category: scriptCategory === 'all' ? undefined : scriptCategory,
        q: debouncedMarketQuery || undefined,
        limit: MARKET_PAGE,
      }),
  );
  const marketScripts = marketplace.data ?? EMPTY_MARKET;
  const ownedIds = useMemo(() => new Set(ownedScripts.map((s) => s.id)), [ownedScripts]);

  const fetchTemplatesByCategory = useCallback(async () => {
    try {
      setLoading(true);
      const categoryTemplates = await apiService.getIntimacyTemplatesByCategory(selectedCategory);
      setTemplates(categoryTemplates);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : tr('無法載入模板', 'Couldn\'t load templates');
      setError(errorMessage);
      console.error('Failed to fetch intimacy templates by category:', err);
    } finally {
      setLoading(false);
    }
  }, [selectedCategory]);

  useEffect(() => {
    if (
      selectedCategory &&
      selectedCategory !== 'custom' &&
      selectedCategory !== 'date' &&
      selectedCategory !== 'roleplay' &&
      selectedCategory !== 'reconciliation' &&
      selectedCategory !== 'negotiation'
    ) {
      fetchTemplatesByCategory();
    }
  }, [selectedCategory, fetchTemplatesByCategory]);

  // Load recent events the first time the reconciliation branch opens, so the
  // user can (optionally) ground the opener in a real incident. Non-fatal: the
  // flow still works with no events (a generic ice-breaker).
  useEffect(() => {
    if (currentStep !== 'reconcile' || reconcileEvents.length > 0) return;
    let cancelled = false;
    (async () => {
      try {
        setReconcileEventsLoading(true);
        const { events } = await apiService.listEvents({ limit: 8 });
        if (!cancelled) setReconcileEvents(events);
      } catch (err) {
        // Non-fatal — the user can still pick an intensity without an event.
        console.error('Failed to load events for reconciliation:', err);
      } finally {
        if (!cancelled) setReconcileEventsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentStep, reconcileEvents.length]);

  // Load the shared plans the first time the 替代方案協商 branch opens. Non-
  // fatal: the invite still works without linking any plan.
  useEffect(() => {
    if (selectedCategory !== 'negotiation' || negotiationPlans !== null) return;
    let cancelled = false;
    apiService.getAlternativePlans()
      .then((plans) => {
        if (!cancelled) setNegotiationPlans(plans.filter((p) => p.status !== 'disabled'));
      })
      .catch((err) => {
        if (cancelled) return;
        setNegotiationPlans([]);
        setNegotiationPlansError(err instanceof Error && err.message
          ? err.message
          : tr('共同方案暫時載入不了，你仍可以先送出邀請', 'Couldn\'t load your shared plans. You can still send the invitation'));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedCategory, negotiationPlans]);

  const toggleLinkedPlan = function (planId: string) {
    setLinkedPlanIds((prev) => (prev.includes(planId) ? prev.filter((id) => id !== planId) : [...prev, planId].slice(0, 10)));
  };

  const toggleLinkedSample = function (sampleId: string) {
    setLinkedSampleIds((prev) => (prev.includes(sampleId) ? prev.filter((id) => id !== sampleId) : [...prev, sampleId]));
  };

  const linkedPlans = (negotiationPlans || []).filter((p) => linkedPlanIds.includes(p.id));
  const linkedSamples = planSamples.filter((s) => linkedSampleIds.includes(s.id));
  // Everything that will be attached, for the confirm step.
  const linkedTitles = [...linkedPlans.map((p) => p.title), ...linkedSamples.map((s) => s.title)];

  // Turn picked samples into shared plans (reusing a live plan with the same
  // name instead of duplicating it), then return every id to link.
  const resolveLinkedPlanIds = async function (): Promise<string[]> {
    const ids = [...linkedPlanIds];
    for (const sample of linkedSamples) {
      const existing = (negotiationPlans || []).find((p) => p.title === sample.title);
      if (existing) {
        if (!ids.includes(existing.id)) ids.push(existing.id);
        continue;
      }
      const scenario = sample.scriptTitle ? ownedScripts.find((sc) => sc.title === sample.scriptTitle)?.scenario : undefined;
      const plan = await apiService.createAlternativePlan({
        title: sample.title,
        interaction: sample.interaction || undefined,
        timePrep: sample.timePrep || undefined,
        scriptId: sample.scriptTitle ? sample.scriptId || null : null,
        scriptTitle: sample.scriptTitle || null,
        scriptScenario: scenario || null,
      });
      ids.push(plan.id);
    }
    return ids.slice(0, 10);
  };

  // Lazily load marketplace favorites the first time the roleplay branch opens.
  useEffect(() => {
    if (currentStep !== 'script' || favoriteScripts.length > 0) return;
    let cancelled = false;
    (async () => {
      try {
        const favs = await apiService.getFavoritedMarketplaceScripts();
        if (cancelled) return;
        setFavoriteScripts(favs.map((f) => toFormScript(f, false)));
      } catch (err) {
        // Non-fatal — the user can still pick from default/custom scripts.
        console.error('Failed to load favorited marketplace scripts:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentStep, favoriteScripts.length]);

  const handleCategorySelect = function (categoryId: string) {
    setSelectedCategory(categoryId);
    setSelectedTemplate(null);
    setCustomMessage('');
    setDateTheme('');
    setDateLocation('');
    if (categoryId === 'date') {
      setRequestType('scheduled');
      setCurrentStep('customize');
    } else if (categoryId === 'custom') {
      setCurrentStep('customize');
    } else if (categoryId === 'negotiation') {
      setRequestType('intimate');
      setCustomMessage(NEGOTIATION_STARTER);
      setCurrentStep('customize');
    } else if (categoryId === 'roleplay') {
      setCurrentStep('script');
    } else if (categoryId === 'reconciliation') {
      setCurrentStep('reconcile');
    } else if (categoryId === 'guidance') {
      setGuidanceSelected(new Set());
      setCurrentStep('guidance');
    } else {
      setCurrentStep('template');
    }
  };

  // Opened from a 關係解方手冊 CTA: skip the type picker once per opening.
  useEffect(() => {
    if (isOpen && initialCategory && currentStep === 'category' && !selectedCategory) {
      handleCategorySelect(initialCategory);
    }
    // Only on open / when the requested type changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialCategory]);

  const toggleGuidancePhrase = function (phraseKey: string) {
    setGuidanceSelected((prev) => {
      const next = new Set(prev);
      if (next.has(phraseKey)) next.delete(phraseKey);
      else next.add(phraseKey);
      return next;
    });
  };

  // Compose the selected guide phrases into one message, in the guide's
  // canonical order (not click order), then continue to the customize step.
  const handleGuidanceContinue = function () {
    const lines: string[] = [];
    for (const tier of conflictPhraseTiers) {
      tier.phrases.forEach((phrase, i) => {
        if (guidanceSelected.has(`${tier.key}-${i}`)) lines.push(`・${phrase}`);
      });
    }
    if (lines.length === 0) return;
    setCustomMessage(tr(`想讓你知道，當我情緒上來時，你可以這樣接住我：\n\n${lines.join('\n')}`, `I want you to know: when my feelings rise, here's how you can hold me:\n\n${lines.join('\n')}`));
    setCurrentStep('customize');
  };

  const handleTemplateSelect = function (template: IntimacyTemplate) {
    setSelectedTemplate(template);
    setCustomMessage(tr(`${template.timeHint}，${template.roleplaySetup}`, `${template.timeHint}, ${template.roleplaySetup}`));
    setCurrentStep('customize');
  };

  const generateMessages = useCallback(async (script: FormScript, regenerate = false) => {
    setAiLoading(true);
    setError(null);
    setAiSummary('');
    setAiMessages([]);
    setSelectedAiLevel(null);
    setFeedbackGiven({});
    setDownOpenLevel(null);
    setDownText('');
    try {
      const res = await apiService.generateRoleplayMessages({
        scriptId: script.id,
        scriptTitle: script.title,
        scriptScenario: script.scenario,
        scriptBody: script.script,
        category: script.category,
        regenerate,
        scriptSource: script.fromMarketplace ? 'marketplace' : 'owned',
      });
      setAiSummary(res.summary);
      setAiMessages(res.messages.filter((m) => m.text && m.text.trim()));
    } catch (err) {
      // 429/AI_DAILY_LIMIT_REACHED is also dispatched globally by the api
      // interceptor; we still show the specific message inline here.
      setError(
        err instanceof Error
          ? err.message
          : tr('AI 暫時無法生成建議訊息，請稍後再試，或直接自行輸入邀請內容', 'The AI can\'t suggest a message right now. Please try again in a moment, or write your invitation yourself'),
      );
    } finally {
      setAiLoading(false);
    }
  }, []);

  const handleSelectScript = function (script: FormScript) {
    setSelectedScript(script);
    setCurrentStep('aimsg');
    generateMessages(script);
  };

  const handleSelectAiMessage = function (m: RoleplayMessageSuggestion) {
    setCustomMessage(m.text);
    setSelectedAiLevel(m.level);
    setCurrentStep('customize');
  };

  // Thumb up posts immediately. Thumb down opens an optional reason box and
  // posts once on 送出 (so a down is one row, optionally carrying the text).
  // A synchronous per-level lock stops a double-tap from writing duplicate
  // feedback rows (the fire-and-forget POST had no guard).
  const feedbackLockRef = useRef<Set<string>>(new Set());
  const sendLockRef = useRef(false);
  const sendFeedback = function (m: RoleplayMessageSuggestion, rating: 'up' | 'down', feedbackText?: string) {
    if (feedbackLockRef.current.has(m.level)) return;
    feedbackLockRef.current.add(m.level);
    setFeedbackGiven((prev) => ({ ...prev, [m.level]: rating }));
    apiService.submitRoleplayMessageFeedback({
      scriptId: selectedScript?.id,
      scriptTitle: selectedScript?.title,
      level: m.level,
      messageText: m.text,
      rating,
      feedbackText,
    });
  };

  const handleThumbUp = function (m: RoleplayMessageSuggestion) {
    setDownOpenLevel((cur) => (cur === m.level ? null : cur));
    sendFeedback(m, 'up');
  };

  const handleThumbDown = function (m: RoleplayMessageSuggestion) {
    setDownText('');
    setDownOpenLevel((cur) => (cur === m.level ? null : m.level));
  };

  const submitDownFeedback = function (m: RoleplayMessageSuggestion) {
    sendFeedback(m, 'down', downText.trim() || undefined);
    setDownOpenLevel(null);
    setDownText('');
  };

  const generateOpeners = useCallback(async (intensity: ReconciliationIntensity, eventId: string | null) => {
    setReconcileLoading(true);
    setError(null);
    setReconcileOpeners([]);
    setReconcileIntensity(intensity);
    try {
      const openers = await apiService.generateReconciliationOpeners(intensity, eventId);
      setReconcileOpeners(openers);
    } catch (err) {
      // 429/AI_DAILY_LIMIT_REACHED is also dispatched globally by the api
      // interceptor; we still show the specific message inline here.
      setError(
        err instanceof Error
          ? err.message
          : tr('AI 暫時無法產生開場白，請稍後再試，或直接自行輸入和解內容。', 'The AI can\'t come up with an opener right now. Please try again in a moment, or write your message yourself.'),
      );
    } finally {
      setReconcileLoading(false);
    }
  }, []);

  const handleSelectOpener = function (opener: ReconciliationOpener) {
    setCustomMessage(opener.text);
    setCurrentStep('customize');
  };

  const handleSendRequest = async function () {
    // Ref lock closes the render-race window that `disabled={loading}` alone
    // leaves open: two clicks in the same tick would both send an invitation.
    if (sendLockRef.current) return;
    sendLockRef.current = true;
    try {
      setLoading(true);
      setError(null);

      const messageContent = customMessage.trim();
      if (!messageContent) {
        setError(tr('請輸入邀請內容', 'Please enter your invitation'));
        return;
      }

      const altPlanIds = isNegotiation ? await resolveLinkedPlanIds() : undefined;

      await apiService.createIntimacyRequest({
        messageContent,
        requestType:
          isDate
            ? 'date'
            : selectedCategory === 'compliment'
            ? 'compliment'
            : selectedCategory === 'reconciliation'
            ? 'reconciliation'
            : selectedCategory === 'guidance'
            ? 'guidance'
            : isNegotiation
            ? 'negotiation'
            : requestType,
        roleplayCategory: isRoleplay ? selectedScript?.category : undefined,
        // Name the script + its 簡介 so the recipient (who may never have seen
        // it) knows what the in-character message refers to and can jump to it.
        scriptTitle: isRoleplay ? selectedScript?.title : undefined,
        scriptScenario: isRoleplay ? selectedScript?.scenario : undefined,
        dateLocation: isDate ? dateLocation.trim() || undefined : undefined,
        dateTheme: isDate ? dateTheme.trim() || undefined : undefined,
        scheduledTime:
          !isNegotiation && requestType === 'scheduled' && scheduledTime ? localInputToIsoInTz(scheduledTime, tz) : undefined,
        altPlanIds,
      });

      onSuccess();
      resetForm();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('發送失敗', 'Couldn\'t send'));
    } finally {
      setLoading(false);
      sendLockRef.current = false;
    }
  };

  const resetForm = function () {
    setCurrentStep('category');
    setSelectedCategory('');
    setSelectedTemplate(null);
    setCustomMessage('');
    setRequestType('intimate');
    setScheduledTime('');
    setDateTheme('');
    setDateLocation('');
    setError(null);
    setScriptCategory('all');
    setScriptTag(null);
    setTagsExpanded(false);
    setScriptSource('mine');
    setMarketQuery('');
    setSelectedScript(null);
    setAiSummary('');
    setAiMessages([]);
    setAiLoading(false);
    setSelectedAiLevel(null);
    setFeedbackGiven({});
    setDownOpenLevel(null);
    setDownText('');
    setReconcileEvents([]);
    setReconcileEventsLoading(false);
    setSelectedEventId(null);
    setReconcileIntensity(null);
    setReconcileOpeners([]);
    setReconcileLoading(false);
    setGuidanceSelected(new Set());
    setNegotiationPlans(null);
    setNegotiationPlansError(null);
    setLinkedPlanIds([]);
    setLinkedSampleIds([]);
  };

  const handleClose = function () {
    resetForm();
    onClose();
  };

  // Where the customize step's "返回" goes, depending on the active branch.
  const customizeBackStep: Step = isRoleplay
    ? 'aimsg'
    : isReconciliation
    ? 'reconcile'
    : isGuidance
    ? 'guidance'
    : selectedCategory === 'custom' || isNegotiation || isDate
    ? 'category'
    : 'template';

  useScrollLock(isOpen);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg max-w-2xl w-full max-h-[min(90vh,calc(100dvh-80px))] overflow-y-auto overscroll-contain">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200">
          <div className="flex items-center space-x-3">
            <Heart className="w-6 h-6 text-pink-500" />
            <h3 className="text-lg sm:text-xl font-semibold text-gray-900">{tr('發送親密邀請', 'Send an intimacy invitation')}</h3>
          </div>
          <button onClick={handleClose} className="text-gray-400 hover:text-gray-600 transition-colors">
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Progress — one slim row so the step content gets the screen. */}
        <div className="px-4 sm:px-6 py-2 border-b border-gray-100" data-testid="intimacy-progress">
          <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
            <span>
              <span className="font-medium text-pink-600">{flowSteps.indexOf(currentStep) + 1}</span>
              /{flowSteps.length} {STEP_LABEL[currentStep]}
            </span>
          </div>
          <div className="flex gap-1">
            {flowSteps.map((step, index) => (
              <div
                key={step}
                className={`h-1 flex-1 rounded-full ${
                  currentStep === step
                    ? 'bg-pink-500'
                    : flowSteps.indexOf(currentStep) > index
                    ? 'bg-green-500'
                    : 'bg-gray-200'
                }`}
              />
            ))}
          </div>
        </div>

        {/* Content */}
        <div className="p-4 sm:p-6">
          {error && (
            <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg">
              <p className="text-red-600 text-sm">{error}</p>
            </div>
          )}

          {/* Step 1: Category Selection */}
          {currentStep === 'category' && (
            <div className="space-y-4">
              <h4 className="text-lg font-medium text-gray-900 mb-4">{tr('選擇邀請類型', 'Choose an invitation type')}</h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {categories.map((category) => (
                  <button
                    key={category.id}
                    data-testid={`intimacy-category-${category.id}`}
                    onClick={() => handleCategorySelect(category.id)}
                    className="p-4 border border-gray-200 rounded-lg hover:border-pink-300 hover:bg-pink-50 transition-colors text-left"
                  >
                    <div className="flex items-center space-x-3 mb-2">
                      <span className="text-2xl">{category.emoji}</span>
                      <h5 className="font-medium text-gray-900">{category.name}</h5>
                    </div>
                    <p className="text-sm text-gray-600">{category.description}</p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Step 2 (roleplay): Pick a script */}
          {currentStep === 'script' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900">{tr('選擇劇本', 'Choose a script')}</h4>
                <button onClick={() => setCurrentStep('category')} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('返回選擇類型', 'Back to types')}
                </button>
              </div>

              {/* Source: the couple's own scripts, or all of 創作市集 */}
              <div className="grid grid-cols-2 gap-1 p-1 bg-gray-100 rounded-lg" role="tablist" aria-label={tr('劇本來源', 'Script source')}>
                {([
                  { id: 'mine', label: tr('🎭 我的劇本', '🎭 My scripts') },
                  { id: 'marketplace', label: tr('🛍️ 創作市集', '🛍️ Marketplace') },
                ] as { id: ScriptSource; label: string }[]).map((src) => (
                  <button
                    key={src.id}
                    type="button"
                    role="tab"
                    aria-selected={scriptSource === src.id}
                    data-testid={`roleplay-source-${src.id}`}
                    onClick={() => setScriptSource(src.id)}
                    className={`py-1.5 rounded-md text-sm font-medium transition-colors ${
                      scriptSource === src.id ? 'bg-white text-pink-600 shadow-sm' : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    {src.label}
                  </button>
                ))}
              </div>

              {/* Category tabs (shared by both sources) */}
              <div className="flex flex-wrap gap-2">
                {SCRIPT_CATEGORY_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    data-testid={`roleplay-cat-${tab.id}`}
                    onClick={() => setScriptCategory(tab.id)}
                    className={`px-3 py-1.5 rounded-full text-sm border transition-colors ${
                      scriptCategory === tab.id
                        ? 'bg-pink-500 text-white border-pink-500'
                        : 'bg-white text-gray-600 border-gray-200 hover:border-pink-300'
                    }`}
                  >
                    <span className="mr-1">{tab.icon}</span>
                    {tab.label}
                  </button>
                ))}
              </div>

              {scriptSource === 'mine' ? (
              <>
              {/* Tag filter (collapsed by default — dozens of chips buried the
                  list on phones) + sort order */}
              <div className="flex items-center justify-between gap-2">
                {allTags.length > 0 ? (
                  <button
                    type="button"
                    data-testid="roleplay-tags-toggle"
                    onClick={() => setTagsExpanded((v) => !v)}
                    aria-expanded={tagsExpanded}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs border transition-colors ${
                      scriptTag ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-600 border-gray-200 hover:border-pink-300'
                    }`}
                  >
                    {scriptTag ? `#${scriptTag}` : tr(`標籤篩選 (${allTags.length})`, `Filter by tag (${allTags.length})`)}
                    {tagsExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </button>
                ) : (
                  <span />
                )}
                <label className="inline-flex items-center gap-1 text-xs text-gray-500">
                  <ArrowDownUp className="w-3.5 h-3.5" />
                  <span className="sr-only">{tr('排序', 'Sort')}</span>
                  <select
                    data-testid="roleplay-sort"
                    value={scriptSort}
                    onChange={(e) => setScriptSort(e.target.value as ScriptSort)}
                    className="bg-transparent border-none text-xs text-gray-600 focus:ring-0 py-0 pl-0 pr-6"
                  >
                    <option value="newest">{tr('最新建立', 'Newest first')}</option>
                    <option value="oldest">{tr('最早建立', 'Oldest first')}</option>
                  </select>
                </label>
              </div>
              {allTags.length > 0 && tagsExpanded && (
                <div className="flex flex-wrap gap-2" data-testid="roleplay-tag-list">
                  <button
                    onClick={() => { setScriptTag(null); setTagsExpanded(false); }}
                    className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                      !scriptTag ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-500 border-gray-200'
                    }`}
                  >
                    {tr('全部標籤', 'All tags')}
                  </button>
                  {allTags.map((tag) => (
                    <button
                      key={tag}
                      onClick={() => {
                        setScriptTag((cur) => (cur === tag ? null : tag));
                        setTagsExpanded(false);
                      }}
                      className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                        scriptTag === tag
                          ? 'bg-gray-800 text-white border-gray-800'
                          : 'bg-white text-gray-500 border-gray-200 hover:border-pink-300'
                      }`}
                    >
                      #{tag}
                    </button>
                  ))}
                </div>
              )}

              {/* Script list */}
              {filteredScripts.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredScripts.map((script) => (
                    <button
                      key={script.id}
                      data-testid={`roleplay-script-${script.id}`}
                      onClick={() => handleSelectScript(script)}
                      className="flex gap-3 p-3 border border-gray-200 rounded-lg hover:border-pink-300 hover:bg-pink-50 transition-colors text-left"
                    >
                      <div className="w-16 h-16 flex-shrink-0 rounded-md bg-petal-cream-2 overflow-hidden flex items-center justify-center">
                        {script.image ? (
                          <img
                            src={thumbSrc(script.image) ?? script.image}
                            alt={script.title}
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-contain"
                            onError={(e) => {
                              // Older uploads have no thumbnail — use the full cover.
                              if (e.currentTarget.getAttribute('src') !== script.image) e.currentTarget.setAttribute('src', script.image!);
                            }}
                          />
                        ) : (
                          <span className="text-2xl">🎭</span>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-gray-900 text-sm line-clamp-2">{script.title}</p>
                        <p className="text-xs text-gray-500 mt-1 line-clamp-2">{script.scenario}</p>
                      </div>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="text-center py-10 text-gray-500 text-sm">
                  <p>{tr('這個分類／標籤下還沒有你擁有的劇本。', 'You don\'t have any scripts in this category/tag yet.')}</p>
                  <p className="mt-1">{tr('可以到「角色扮演」建立自訂劇本，或直接從創作市集挑一個。', 'Create a custom script in "Role play", or pick one straight from the marketplace.')}</p>
                  <button
                    type="button"
                    data-testid="roleplay-empty-to-marketplace"
                    onClick={() => setScriptSource('marketplace')}
                    className="mt-3 inline-flex items-center gap-1 px-4 py-2 rounded-full bg-pink-500 text-white text-sm hover:bg-pink-600"
                  >
                    <Store className="w-4 h-4" /> {tr('逛創作市集', 'Browse the marketplace')}
                  </button>
                </div>
              )}
              </>
              ) : (
              <>
              {/* 創作市集: server-side search + sort, no favoriting needed */}
              <div className="flex items-center gap-2">
                <label className="flex-1 min-w-0 flex items-center gap-2 px-3 py-1.5 border border-gray-200 rounded-full focus-within:border-pink-300">
                  <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
                  <span className="sr-only">{tr('搜尋創作市集', 'Search the marketplace')}</span>
                  <input
                    type="search"
                    data-testid="roleplay-market-search"
                    value={marketQuery}
                    onChange={(e) => setMarketQuery(e.target.value)}
                    maxLength={100}
                    placeholder={tr('搜尋劇本名稱、情境', 'Search scripts')}
                    className="flex-1 min-w-0 bg-transparent border-none p-0 text-sm focus:ring-0 focus:outline-none"
                  />
                </label>
                <label className="inline-flex items-center gap-1 text-xs text-gray-500 flex-shrink-0">
                  <ArrowDownUp className="w-3.5 h-3.5" />
                  <span className="sr-only">{tr('排序', 'Sort')}</span>
                  <select
                    data-testid="roleplay-market-sort"
                    value={marketSort}
                    onChange={(e) => setMarketSort(e.target.value as MarketSort)}
                    className="bg-transparent border-none text-xs text-gray-600 focus:ring-0 py-0 pl-0 pr-6"
                  >
                    <option value="rating">{tr('評分最高', 'Top rated')}</option>
                    <option value="popular">{tr('最多人評', 'Most reviewed')}</option>
                    <option value="recent">{tr('最新上架', 'Newest')}</option>
                  </select>
                </label>
              </div>

              {marketplace.loading ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" data-testid="roleplay-market-loading" aria-busy="true">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="h-[88px] rounded-lg bg-gray-100 animate-pulse" />
                  ))}
                </div>
              ) : marketplace.error ? (
                <div className="text-center py-8 text-sm text-gray-600" data-testid="roleplay-market-error">
                  <p>{tr('創作市集暫時載入不了，可能是網路不穩。', 'The marketplace didn\'t load — the connection may be unstable.')}</p>
                  <p className="mt-1 text-gray-500">{tr('可以重試，或先從「我的劇本」挑一個。', 'Try again, or pick one from "My scripts" for now.')}</p>
                  <button
                    type="button"
                    onClick={() => marketplace.refetch()}
                    className="mt-3 inline-flex items-center gap-1 px-4 py-2 rounded-full border border-pink-300 text-pink-600 hover:bg-pink-50"
                  >
                    <RefreshCw className="w-4 h-4" /> {tr('重試', 'Retry')}
                  </button>
                </div>
              ) : marketScripts.length > 0 ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {marketScripts.map((m) => (
                      <button
                        key={m.id}
                        data-testid={`roleplay-market-script-${m.id}`}
                        onClick={() => handleSelectScript(toFormScript(m, !ownedIds.has(m.id)))}
                        className="flex gap-3 p-3 border border-gray-200 rounded-lg hover:border-pink-300 hover:bg-pink-50 transition-colors text-left"
                      >
                        <div className="w-16 h-16 flex-shrink-0 rounded-md bg-petal-cream-2 overflow-hidden flex items-center justify-center">
                          {m.thumbnailUrl ? (
                            <img
                              src={thumbSrc(m.thumbnailUrl) ?? m.thumbnailUrl}
                              alt={m.title}
                              loading="lazy"
                              decoding="async"
                              className="w-full h-full object-contain"
                              onError={(e) => {
                                if (e.currentTarget.getAttribute('src') !== m.thumbnailUrl) e.currentTarget.setAttribute('src', m.thumbnailUrl!);
                              }}
                            />
                          ) : (
                            <span className="text-2xl">🎭</span>
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-gray-900 text-sm line-clamp-2">{m.title}</p>
                          <p className="text-xs text-gray-500 mt-0.5 line-clamp-2">{m.scenario}</p>
                          <div className="mt-1 flex items-center gap-2 min-w-0">
                            <span className="text-[11px] text-gray-400 truncate">by {m.authorName}</span>
                            <StarRating value={m.avgStars} count={m.ratingCount} showCount size={11} />
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                  {marketScripts.length >= MARKET_PAGE && (
                    <p className="text-center text-xs text-gray-400">
                      {tr(`先顯示前 ${MARKET_PAGE} 個，用上方搜尋找更多。`, `Showing the first ${MARKET_PAGE} — search above to find more.`)}
                    </p>
                  )}
                </>
              ) : (
                <div className="text-center py-10 text-gray-500 text-sm" data-testid="roleplay-market-empty">
                  {debouncedMarketQuery ? (
                    <>
                      <p>{tr(`創作市集裡沒有符合「${debouncedMarketQuery}」的劇本。`, `No marketplace scripts match "${debouncedMarketQuery}".`)}</p>
                      <p className="mt-1">{tr('換個關鍵字或分類，或切回「我的劇本」。', 'Try another keyword or category, or switch back to "My scripts".')}</p>
                    </>
                  ) : (
                    <>
                      <p>{tr('這個分類在創作市集還沒有劇本。', 'No marketplace scripts in this category yet.')}</p>
                      <p className="mt-1">{tr('換個分類看看，或從「我的劇本」挑一個。', 'Try another category, or pick one from "My scripts".')}</p>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => setScriptSource('mine')}
                    className="mt-3 inline-flex items-center gap-1 px-4 py-2 rounded-full border border-pink-300 text-pink-600 hover:bg-pink-50"
                  >
                    {tr('看我的劇本', 'See my scripts')}
                  </button>
                </div>
              )}
              </>
              )}
            </div>
          )}

          {/* Step 3 (roleplay): AI-generated messages */}
          {currentStep === 'aimsg' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900 flex items-center gap-2">
                  <Wand2 className="w-5 h-5 text-pink-500" /> {tr('AI 入戲開場邀請', 'AI in-character invitations')}
                </h4>
                <button onClick={() => setCurrentStep('script')} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('返回選劇本', 'Back to scripts')}
                </button>
              </div>

              {selectedScript && (
                <p className="text-sm text-gray-500">
                  {tr('劇本：', 'Script: ')}<span className="font-medium text-gray-700">{selectedScript.title}</span>
                </p>
              )}

              {aiLoading ? (
                <div className="text-center py-12">
                  <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-pink-500"></div>
                  <p className="mt-2 text-gray-600">{tr('AI 正在融入劇本，生成 5 句漸進式邀請…', 'AI is getting into character and writing 5 escalating invitations…')}</p>
                </div>
              ) : aiMessages.length > 0 ? (
                <div className="space-y-3">
                  {aiSummary && (
                    <div className="bg-pink-50 border border-pink-100 rounded-lg p-3">
                      <p className="text-xs font-medium text-pink-600 mb-1">{tr('情境設定', 'Scenario')}</p>
                      <p className="text-sm text-gray-700" data-testid="roleplay-ai-summary">{aiSummary}</p>
                    </div>
                  )}
                  <p className="text-xs text-gray-500">{tr('暗示強度由弱到強，挑一句你喜歡的；選好後下一步可自由編輯。', 'From subtle to bold. Pick one you like; you can edit it freely in the next step.')}</p>
                  {aiMessages.map((m) => {
                    const style = LEVEL_STYLE[m.level] || LEVEL_STYLE.normal;
                    const rated = feedbackGiven[m.level];
                    return (
                      <div
                        key={m.level}
                        className="border border-gray-200 rounded-lg overflow-hidden hover:border-pink-300 transition-colors"
                      >
                        <button
                          data-testid={`roleplay-msg-${m.level}`}
                          onClick={() => handleSelectAiMessage(m)}
                          className="w-full p-4 text-left hover:bg-pink-50 transition-colors"
                        >
                          <div className="flex items-start gap-3">
                            <div className={`w-3 h-3 rounded-full mt-1.5 ${style.dot}`}></div>
                            <div className="flex-1">
                              <span className={`inline-block text-xs px-2 py-0.5 rounded-full border mb-1.5 ${style.chip}`}>
                                {m.label}
                              </span>
                              <p className="text-gray-800 text-sm whitespace-pre-wrap">{m.text}</p>
                            </div>
                          </div>
                        </button>
                        {/* Feedback footer (siblings of the select button — no nested buttons) */}
                        <div className="flex items-center gap-2 px-4 py-2 bg-gray-50 border-t border-gray-100">
                          <span className="text-xs text-gray-400">{tr('這句如何？', 'How\'s this one?')}</span>
                          <button
                            data-testid={`roleplay-thumbup-${m.level}`}
                            onClick={() => handleThumbUp(m)}
                            className={`p-1.5 rounded-md transition-colors ${
                              rated === 'up' ? 'bg-green-100 text-green-600' : 'text-gray-400 hover:bg-gray-100'
                            }`}
                            aria-label={tr("讚", 'Like')}
                          >
                            <ThumbsUp className="w-4 h-4" />
                          </button>
                          <button
                            data-testid={`roleplay-thumbdown-${m.level}`}
                            onClick={() => handleThumbDown(m)}
                            className={`p-1.5 rounded-md transition-colors ${
                              rated === 'down' ? 'bg-rose-100 text-rose-600' : 'text-gray-400 hover:bg-gray-100'
                            }`}
                            aria-label={tr("不喜歡", 'Dislike')}
                          >
                            <ThumbsDown className="w-4 h-4" />
                          </button>
                          {rated && <span className="text-xs text-gray-400 ml-1">{tr('已回饋，謝謝！', 'Thanks for the feedback!')}</span>}
                        </div>
                        {downOpenLevel === m.level && (
                          <div className="px-4 py-2 bg-gray-50 border-t border-gray-100 space-y-2">
                            <textarea
                              value={downText}
                              onChange={(e) => setDownText(e.target.value)}
                              placeholder={tr("想告訴我們哪裡不喜歡嗎？（選填）", 'Want to tell us what you didn\'t like? (optional)')}
                              rows={2}
                              className="w-full p-2 text-sm border border-gray-300 rounded-md focus:ring-1 focus:ring-pink-400 resize-none"
                            />
                            <div className="flex justify-end gap-2">
                              <button
                                onClick={() => {
                                  setDownOpenLevel(null);
                                  setDownText('');
                                }}
                                className="px-3 py-1 text-xs text-gray-500 hover:text-gray-700"
                              >
                                {tr('取消', 'Cancel')}
                              </button>
                              <button
                                onClick={() => submitDownFeedback(m)}
                                className="px-3 py-1 text-xs bg-gray-800 text-white rounded-md hover:bg-gray-700"
                              >
                                {tr('送出回饋', 'Send feedback')}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}

                  <div className="flex flex-wrap justify-between gap-3 pt-1">
                    <button
                      onClick={() => selectedScript && generateMessages(selectedScript, true)}
                      data-testid="roleplay-regenerate"
                      className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors flex items-center gap-2 text-sm"
                    >
                      <RefreshCw className="w-4 h-4" /> {tr('重新生成', 'Regenerate')}
                    </button>
                    <button
                      onClick={() => {
                        setCustomMessage('');
                        setSelectedAiLevel(null);
                        setCurrentStep('customize');
                      }}
                      className="px-4 py-2 text-pink-600 hover:text-pink-700 transition-colors flex items-center gap-2 text-sm"
                    >
                      <Sparkles className="w-4 h-4" /> {tr('自行輸入', 'Write my own')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="text-center py-10 text-gray-500 text-sm space-y-3">
                  <p>{tr('AI 暫時無法生成這個劇本的建議訊息。', 'The AI can\'t suggest messages for this script right now.')}</p>
                  <div className="flex justify-center gap-3">
                    <button
                      onClick={() => selectedScript && generateMessages(selectedScript, true)}
                      className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors flex items-center gap-2"
                    >
                      <RefreshCw className="w-4 h-4" /> {tr('重新生成', 'Regenerate')}
                    </button>
                    <button
                      onClick={() => {
                        setCustomMessage('');
                        setCurrentStep('customize');
                      }}
                      className="px-4 py-2 bg-pink-500 text-white rounded-lg hover:bg-pink-600 transition-colors"
                    >
                      {tr('自行輸入邀請內容', 'Write my invitation myself')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Step 2 (reconciliation): pick an event + intensity → AI openers */}
          {currentStep === 'reconcile' && (
            <div className="space-y-5">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900 flex items-center gap-2">
                  <Wand2 className="w-5 h-5 text-pink-500" /> {tr('AI 破冰開場白', 'AI icebreaker')}
                </h4>
                <button onClick={() => setCurrentStep('category')} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('返回選擇類型', 'Back to types')}
                </button>
              </div>

              <p className="text-sm text-gray-500">
                {tr('吵架後拉不下臉？挑一個強度，AI 幫你想一句中性、給對方台階的第一句話，試試對方願不願意開啟對話。', 'Can\'t bring yourself to speak first after a fight? Pick an intensity, and AI suggests a neutral first line that offers them a way back, to see if they\'re open to talking.')}
              </p>

              {/* (Optional) pick a related event for context */}
              <div className="space-y-2">
                <p className="text-sm font-medium text-gray-700">
                  {tr('選一個相關對話', 'Pick a related conversation')} <span className="text-gray-400 font-normal">{tr('（可略過）', ' (optional)')}</span>
                </p>
                {reconcileEventsLoading ? (
                  <p className="text-sm text-gray-400">{tr('載入對話中…', 'Loading conversations…')}</p>
                ) : reconcileEvents.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      data-testid="reconcile-event-none"
                      onClick={() => setSelectedEventId(null)}
                      className={`px-3 py-1.5 rounded-full text-sm border transition-colors ${
                        selectedEventId === null
                          ? 'bg-gray-800 text-white border-gray-800'
                          : 'bg-white text-gray-500 border-gray-200 hover:border-pink-300'
                      }`}
                    >
                      {tr('不選，直接想開場白', 'Skip, just suggest an opener')}
                    </button>
                    {reconcileEvents.map((ev) => (
                      <button
                        key={ev.id}
                        data-testid={`reconcile-event-${ev.id}`}
                        onClick={() => setSelectedEventId((cur) => (cur === ev.id ? null : ev.id))}
                        className={`px-3 py-1.5 rounded-full text-sm border transition-colors max-w-[16rem] truncate ${
                          selectedEventId === ev.id
                            ? 'bg-pink-500 text-white border-pink-500'
                            : 'bg-white text-gray-600 border-gray-200 hover:border-pink-300'
                        }`}
                        title={ev.title}
                      >
                        {ev.title}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-gray-400">
                    {tr('目前沒有可參考的對話，沒關係，直接挑一個強度就能產生通用的破冰開場白。', 'No conversations to reference right now. That\'s fine; pick an intensity to get a general icebreaker.')}
                  </p>
                )}
                {!reconcileEventsLoading && reconcileEvents.length > 0 && (
                  <p className="text-xs text-gray-400" data-testid="reconcile-event-hint">
                    {selectedEventId
                      ? tr('AI 會根據這段對話的具體細節寫開場白，讓對方知道你在回應這件事。', 'AI will write openers around the details of this conversation, so they know you\'re responding to it.')
                      : tr('選一段對話，開場白會針對那件事；不選則產生輕鬆的日常問候。', 'Pick a conversation to get openers about that issue; skip it for a light everyday hello.')}
                  </p>
                )}
              </div>

              {/* Pick an intensity */}
              <div className="space-y-2">
                <p className="text-sm font-medium text-gray-700">{tr('選擇強度', 'Choose intensity')}</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {RECONCILE_INTENSITIES.map((lvl) => (
                    <button
                      key={lvl.key}
                      data-testid={`reconcile-intensity-${lvl.key}`}
                      onClick={() => setReconcileIntensity(lvl.key)}
                      className={`p-3 border rounded-lg text-left transition-colors ${
                        reconcileIntensity === lvl.key
                          ? 'border-pink-400 bg-pink-50'
                          : 'border-gray-200 hover:border-pink-300'
                      }`}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <span className={`w-2.5 h-2.5 rounded-full ${lvl.dot}`}></span>
                        <span className="font-medium text-gray-900 text-sm">
                          {lvl.emoji} {lvl.label}
                        </span>
                      </div>
                      <p className="text-xs text-gray-500">{lvl.desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Generate / results */}
              {reconcileLoading ? (
                <div className="text-center py-10">
                  <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-pink-500"></div>
                  <p className="mt-2 text-gray-600">{tr('AI 正在想幾句適合的破冰開場白…', 'AI is thinking of a few good icebreakers…')}</p>
                </div>
              ) : reconcileOpeners.length > 0 ? (
                <div className="space-y-3">
                  <p className="text-xs text-gray-500">{tr('挑一句你喜歡的，下一步可自由編輯後再送出。', 'Pick one you like; you can edit it freely before sending.')}</p>
                  {reconcileOpeners.map((o, i) => (
                    <button
                      key={i}
                      data-testid={`reconcile-opener-${i}`}
                      onClick={() => handleSelectOpener(o)}
                      className="w-full p-4 text-left border border-gray-200 rounded-lg hover:border-pink-300 hover:bg-pink-50 transition-colors"
                    >
                      <span className="inline-block text-xs px-2 py-0.5 rounded-full border border-pink-200 bg-pink-50 text-pink-600 mb-1.5">
                        {o.label}
                      </span>
                      <p className="text-gray-800 text-sm whitespace-pre-wrap">{o.text}</p>
                    </button>
                  ))}
                  <div className="flex flex-wrap justify-between gap-3 pt-1">
                    <button
                      onClick={() => reconcileIntensity && generateOpeners(reconcileIntensity, selectedEventId)}
                      data-testid="reconcile-regenerate"
                      className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors flex items-center gap-2 text-sm"
                    >
                      <RefreshCw className="w-4 h-4" /> {tr('重新生成', 'Regenerate')}
                    </button>
                    <button
                      onClick={() => {
                        setCustomMessage('');
                        setCurrentStep('customize');
                      }}
                      className="px-4 py-2 text-pink-600 hover:text-pink-700 transition-colors flex items-center gap-2 text-sm"
                    >
                      <Sparkles className="w-4 h-4" /> {tr('自行輸入', 'Write my own')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  data-testid="reconcile-generate"
                  onClick={() => reconcileIntensity && generateOpeners(reconcileIntensity, selectedEventId)}
                  disabled={!reconcileIntensity}
                  className="w-full px-6 py-3 bg-pink-500 text-white rounded-lg hover:bg-pink-600 disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2"
                >
                  <Wand2 className="w-5 h-5" /> {tr('讓 AI 想開場白', 'Let AI suggest an opener')}
                </button>
              )}
            </div>
          )}

          {/* Step 2 (guidance): pick steps/phrases from the 8-step guide */}
          {currentStep === 'guidance' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900">{tr('情緒指引', 'Emotion guide')}</h4>
                <button onClick={() => setCurrentStep('category')} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('返回選擇類型', 'Back to types')}
                </button>
              </div>
              <p className="text-sm text-gray-600">
                {tr('這不是要對方道歉或認錯，而是讓 TA 知道：當你情緒上來時，怎麼做能讓你比較好受。挑幾句你最想說的，傳給對方。', 'This isn\'t about getting them to apologize or admit fault. It\'s letting them know what helps you feel better when your feelings rise. Pick the lines you most want to say and send them.')}
              </p>

              <div className="space-y-4">
                {conflictPhraseTiers.map((tier) => (
                  <div key={tier.key} className={`rounded-lg border p-4 ${tier.cardClass}`}>
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 mb-2">
                      <span
                        className={`inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide ${tier.badgeClass} px-2 py-0.5 rounded`}
                      >
                        <span aria-hidden>{tier.dot}</span>
                        {tier.badge}
                      </span>
                      <span className="text-sm font-medium text-gray-800">{tier.title}</span>
                    </div>
                    <div className="space-y-2">
                      {tier.phrases.map((phrase, i) => {
                        const phraseKey = `${tier.key}-${i}`;
                        const checked = guidanceSelected.has(phraseKey);
                        return (
                          <button
                            key={phraseKey}
                            type="button"
                            data-testid={`guidance-phrase-${phraseKey}`}
                            onClick={() => toggleGuidancePhrase(phraseKey)}
                            className={`w-full text-left flex items-start gap-2 rounded-md border p-2.5 transition-colors ${
                              checked
                                ? 'border-pink-400 bg-pink-50'
                                : 'border-white bg-white/70 hover:border-pink-200'
                            }`}
                          >
                            <span
                              className={`mt-0.5 flex-shrink-0 w-4 h-4 rounded border flex items-center justify-center ${
                                checked ? 'bg-pink-500 border-pink-500 text-white' : 'border-gray-300 bg-white'
                              }`}
                            >
                              {checked && <Check className="w-3 h-3" strokeWidth={3} />}
                            </span>
                            <span className="text-sm text-gray-800 leading-relaxed">{phrase}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>

              <button
                data-testid="guidance-continue"
                onClick={handleGuidanceContinue}
                disabled={guidanceSelected.size === 0}
                className="w-full px-6 py-3 bg-pink-500 text-white rounded-lg hover:bg-pink-600 disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2"
              >
                <Send className="w-5 h-5" />
                {tr('已選', 'Selected')} {guidanceSelected.size} {tr('句，繼續', ' lines, continue')}
              </button>
            </div>
          )}

          {/* Step 2 (compliment): Template Selection */}
          {currentStep === 'template' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900">
                  {selectedCategory === 'compliment'
                    ? tr('選擇讚美訊息', 'Choose a compliment')
                    : selectedCategory === 'reconciliation'
                    ? tr('選擇和解訊息', 'Choose a make-up message')
                    : tr('選擇訊息模板', 'Choose a message template')}
                </h4>
                <button onClick={() => setCurrentStep('category')} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('返回選擇類型', 'Back to types')}
                </button>
              </div>

              {loading ? (
                <div className="text-center py-8">
                  <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-pink-500"></div>
                  <p className="mt-2 text-gray-600">{tr('載入模板中...', 'Loading templates...')}</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {templates.length > 0 ? (
                    templates.map((template) => {
                      const isSelected = selectedTemplate?.id === template.id;
                      return (
                        <button
                          key={template.id}
                          onClick={() => handleTemplateSelect(template)}
                          className={`w-full p-4 border rounded-lg transition-colors text-left ${
                            isSelected ? 'border-pink-400 bg-pink-50' : 'border-gray-200 hover:border-pink-300 hover:bg-pink-50'
                          }`}
                        >
                          <div className="flex items-start space-x-3">
                            <div
                              className={`w-3 h-3 rounded-full mt-2 ${
                                template.suggestionLevel === 'subtle'
                                  ? 'bg-green-400'
                                  : template.suggestionLevel === 'moderate'
                                  ? 'bg-yellow-400'
                                  : 'bg-red-400'
                              }`}
                            ></div>
                            <div className="flex-1">
                              <p className="text-gray-900 font-medium mb-1">{template.timeHint}</p>
                              <p className="text-gray-600 text-sm">{template.roleplaySetup}</p>
                            </div>
                          </div>
                        </button>
                      );
                    })
                  ) : selectedCategory === 'compliment' || selectedCategory === 'reconciliation' ? (
                    [
                      { timeHint: tr('甜蜜時光', 'Sweet time'), roleplaySetup: tr('你好溫柔，你是我的女神 💕', 'You\'re so gentle. You\'re my goddess 💕') },
                      { timeHint: tr('愛的告白', 'Declaration of love'), roleplaySetup: tr('你是我見過最美麗的人，每天和你在一起都是幸福 ✨', 'You\'re the most beautiful person I\'ve ever met. Every day with you is happiness ✨') },
                      { timeHint: tr('溫馨時刻', 'Warm moment'), roleplaySetup: tr('你的笑容是我最愛的風景，能讓我的心瞬間溫暖 😊', 'Your smile is my favorite view. It warms my heart in an instant 😊') },
                      { timeHint: tr('深情表達', 'Heartfelt'), roleplaySetup: tr('謝謝你一直在我身邊，你是我生命中最珍貴的禮物 🎁', 'Thank you for always being by my side. You\'re the most precious gift in my life 🎁') },
                      { timeHint: tr('浪漫情話', 'Sweet nothings'), roleplaySetup: tr('和你在一起的每一天，都比昨天更愛你一點 💖', 'Every day with you, I love you a little more than yesterday 💖') },
                      { timeHint: tr('貼心話語', 'Caring words'), roleplaySetup: tr('你總是這麼體貼，讓我覺得自己是世界上最幸運的人 🍀', 'You\'re always so thoughtful. You make me feel like the luckiest person in the world 🍀') },
                      { timeHint: tr('愛意滿滿', 'Full of love'), roleplaySetup: tr('你的溫柔像春風，你的愛像暖陽，照亮了我的整個世界 🌞', 'Your gentleness is like a spring breeze, your love like warm sunshine. You light up my whole world 🌞') },
                      { timeHint: tr('真心話', 'From the heart'), roleplaySetup: tr('遇見你是我這輩子最美好的事，願意和你走過每個春夏秋冬 🌸', 'Meeting you is the best thing that ever happened to me. I want to share every season with you 🌸') },
                      { timeHint: tr('甜蜜宣言', 'Sweet promise'), roleplaySetup: tr('你不只是我的戀人，更是我的最佳朋友和靈魂伴侶 👫', 'You\'re not just my partner, you\'re my best friend and soulmate 👫') },
                      { timeHint: tr('愛的承諾', 'Love\'s promise'), roleplaySetup: tr('無論什麼時候，你都是我心中最特別的那個人 💝', 'No matter when, you\'ll always be the most special person in my heart 💝') },
                    ].map((template, index) => (
                      <button
                        key={index}
                        onClick={() => {
                          setCustomMessage(template.roleplaySetup);
                          setCurrentStep('customize');
                        }}
                        className="w-full p-4 border border-gray-200 rounded-lg hover:border-pink-300 hover:bg-pink-50 transition-colors text-left"
                      >
                        <div className="flex items-start space-x-3">
                          <div className="w-3 h-3 rounded-full mt-2 bg-pink-400"></div>
                          <div className="flex-1">
                            <p className="text-gray-900 font-medium mb-1">{template.timeHint}</p>
                            <p className="text-gray-600 text-sm">{template.roleplaySetup}</p>
                          </div>
                        </div>
                      </button>
                    ))
                  ) : (
                    <div className="text-center py-8 text-gray-500">
                      <p>{tr('無可用模板', 'No templates available')}</p>
                    </div>
                  )}

                  <button
                    onClick={() => setCurrentStep('customize')}
                    className="w-full p-4 border border-gray-200 rounded-lg hover:border-pink-300 hover:bg-pink-50 transition-colors text-left"
                  >
                    <div className="flex items-center space-x-3">
                      <Sparkles className="w-5 h-5 text-pink-500" />
                      <span className="text-gray-900 font-medium">
                        {selectedCategory === 'compliment'
                          ? tr('自訂讚美訊息', 'Custom compliment')
                          : selectedCategory === 'reconciliation'
                          ? tr('自訂和解訊息', 'Custom make-up message')
                          : tr('自訂訊息內容', 'Custom message')}
                      </span>
                    </div>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Step: Customize Message */}
          {currentStep === 'customize' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900">
                  {isDate
                    ? tr('安排你們的約會', 'Plan your date')
                    : selectedCategory === 'compliment'
                    ? tr('自訂讚美內容', 'Custom compliment')
                    : selectedCategory === 'reconciliation'
                    ? tr('自訂和解內容', 'Custom make-up message')
                    : isNegotiation
                    ? tr('說說你的需要', 'Share what you need')
                    : tr('自訂邀請內容', 'Custom invitation')}
                </h4>
                <button onClick={() => setCurrentStep(customizeBackStep)} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('返回', 'Back')}
                </button>
              </div>

              {isDate && (
                <div className="rounded-lg border border-pink-200 bg-pink-50 p-3 text-xs text-gray-700 leading-relaxed" data-testid="date-invite-explainer">
                  {tr(
                    '🍷 約會邀請被對方接受並完成後，會自動計入「成長 › 關係溫度回顧」的本月完成約會次數。',
                    '🍷 Once accepted and completed, date invitations count toward your monthly completed dates in Grow › Relationship warmth.',
                  )}
                </div>
              )}

              {isRoleplay && selectedAiLevel && (
                <p className="text-xs text-gray-500">
                  {tr('已選用 AI 建議', 'Using the AI suggestion')}
                  <span className="text-pink-600 font-medium">
                    {' '}
                    {aiMessages.find((m) => m.level === selectedAiLevel)?.label || ''}
                  </span>
                  {tr('，可自由修改。', '; edit it freely.')}
                </p>
              )}

              {isNegotiation && (
                <div className="rounded-lg border border-pink-200 bg-pink-50 p-3 space-y-1.5" data-testid="negotiation-explainer">
                  <p className="text-sm text-gray-800">{NEGOTIATION_DESCRIPTION}</p>
                  <p className="text-xs text-gray-600">
                    {tr('對方可以選擇「願意一起討論」「稍後再討論」或「暫時不想討論」。接受討論不代表同意任何特定的親密行為；之後你們可以各自提出方案，雙方都認可的才會加入共同方案清單。', 'They can choose "Happy to talk", "Later" or "Not right now". Agreeing to talk never means agreeing to any specific act. Afterwards you can each propose plans, and only ones you both approve join your shared list.')}
                  </p>
                </div>
              )}

              <div className="space-y-4">
                {isDate && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      {tr('約會主題（選填）', 'Date theme (optional)')}
                    </label>
                    <div className="flex flex-wrap gap-2" data-testid="date-theme-chips">
                      {DATE_THEMES.map((theme) => {
                        const active = dateTheme === theme.label;
                        return (
                          <button
                            key={theme.key}
                            type="button"
                            data-testid={`date-theme-${theme.key}`}
                            onClick={() => {
                              if (active) {
                                setDateTheme('');
                              } else {
                                setDateTheme(theme.label);
                                if (!customMessage.trim()) {
                                  setCustomMessage(theme.starter);
                                }
                              }
                            }}
                            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs border transition-colors ${
                              active
                                ? 'bg-pink-500 text-white border-pink-500 font-medium'
                                : 'bg-white text-gray-700 border-gray-200 hover:border-pink-300'
                            }`}
                          >
                            <span aria-hidden="true">{theme.emoji}</span>
                            <span>{theme.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {!isNegotiation && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {isDate ? tr('約會時間方式', 'When') : tr('邀請類型', 'Invitation type')}
                  </label>
                  <div className="flex space-x-4">
                    <label className="flex items-center">
                      <input
                        type="radio"
                        value="scheduled"
                        checked={requestType === 'scheduled'}
                        onChange={(e) => setRequestType(e.target.value as 'scheduled')}
                        className="mr-2"
                      />
                      <span>{tr('預約時間', 'Schedule')}</span>
                    </label>
                    <label className="flex items-center">
                      <input
                        type="radio"
                        value="intimate"
                        checked={requestType === 'intimate'}
                        onChange={(e) => setRequestType(e.target.value as 'intimate')}
                        className="mr-2"
                      />
                      <span>{isDate ? tr('臨時約／今天就好', 'Spontaneous / today') : tr('立即邀請', 'Invite now')}</span>
                    </label>
                  </div>
                </div>
                )}

                {!isNegotiation && requestType === 'scheduled' && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      {isDate
                        ? tr('約會時間（以', 'Date & time (shown in ')
                        : tr('預約時間（以', 'Scheduled time (shown in ')}{' '}
                      {getTimezoneShortLabel(tz)} {tr('顯示）', ')')}
                    </label>
                    <input
                      type="datetime-local"
                      data-testid="intimacy-scheduled-time-input"
                      value={scheduledTime}
                      onChange={(e) => setScheduledTime(e.target.value)}
                      className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500 focus:border-transparent"
                    />
                    <p className="mt-1 text-xs text-gray-500">
                      {tr('💡 雙方都會看到此時間以共用時區（', '💡 You\'ll both see this time in your shared time zone (')}{getTimezoneShortLabel(tz)}{tr('）為準，可在設定中調整。', '). You can change it in Settings.')}
                    </p>
                  </div>
                )}

                {isDate && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      {tr('約會地點（選填）', 'Location (optional)')}
                    </label>
                    <div className="relative">
                      <MapPin className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
                      <input
                        type="text"
                        data-testid="date-location-input"
                        value={dateLocation}
                        onChange={(e) => setDateLocation(e.target.value)}
                        maxLength={200}
                        placeholder={tr('例如：大稻埕碼頭、巷口餐酒館、家裡客廳…', 'e.g. Riverside park, favorite bistro, our living room…')}
                        className="w-full pl-9 pr-3 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500 focus:border-transparent text-sm"
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {isDate
                      ? tr('約會內容與想說的話 *', 'Date plan & note *')
                      : selectedCategory === 'compliment'
                      ? tr('讚美內容 *', 'Compliment *')
                      : selectedCategory === 'reconciliation'
                      ? tr('和解內容 *', 'Make-up message *')
                      : isNegotiation
                      ? tr('想討論的內容 *', 'What you\'d like to talk about *')
                      : tr('邀請內容 *', 'Invitation *')}
                  </label>
                  <textarea
                    data-testid="intimacy-message-input"
                    value={customMessage}
                    onChange={(e) => setCustomMessage(e.target.value)}
                    placeholder={
                      isDate
                        ? tr('寫下你想一起做的事、行程小安排，或是想對另一半說的話…', 'Share what you want to do together, any little plan, or a note for your partner…')
                        : selectedCategory === 'compliment'
                        ? tr('輸入你想對伴侶說的甜蜜讚美...', 'Write a sweet compliment for your partner...')
                        : selectedCategory === 'reconciliation'
                        ? tr('輸入你的真誠道歉和和解訊息...', 'Write your sincere apology and make-up message...')
                        : isNegotiation
                        ? tr('描述你的需要，以及想一起討論的方向…', 'Describe what you need and what you\'d like to explore together…')
                        : tr('輸入你的親密邀請內容...', 'Write your intimacy invitation...')
                    }
                    rows={4}
                    className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500 focus:border-transparent resize-none"
                  />
                  <p className="mt-1 text-xs text-gray-500">{customMessage.length}{tr('/1000 字符', '/1000 characters')}</p>
                </div>

                {isNegotiation && (
                  <div className="rounded-lg border border-gray-200 p-3 space-y-3" data-testid="negotiation-plan-picker">
                    <div>
                      <div className="text-sm font-medium text-gray-700">{tr('想一起討論的方案（選填）', 'Plans to talk about (optional)')}</div>
                      <p className="text-xs text-gray-500 mt-0.5">
                        {tr('勾選的方案會附在邀請裡，對方點一下就能看到內容。', 'Ticked plans are attached to the invitation; your partner can open each one with a tap.')}
                      </p>
                    </div>

                    <div className="space-y-2">
                      <div className="text-xs font-medium text-gray-600">{tr('你們的共同方案', 'Your shared plans')}</div>
                      {negotiationPlans === null ? (
                        <p className="text-xs text-gray-500">{tr('載入共同方案中…', 'Loading your shared plans…')}</p>
                      ) : negotiationPlansError ? (
                        <p className="text-xs text-amber-700">{negotiationPlansError}</p>
                      ) : negotiationPlans.length === 0 ? (
                        <p className="text-xs text-gray-500">{tr('還沒有共同方案，可以從下面的方案挑一個開始。', 'No shared plans yet. Start from one of the plans below.')}</p>
                      ) : (
                        <ul className="space-y-2">
                          {negotiationPlans.map((plan) => (
                            <li key={plan.id}>
                              <PlanOption
                                testId="negotiation-plan-option"
                                checked={linkedPlanIds.includes(plan.id)}
                                onToggle={() => toggleLinkedPlan(plan.id)}
                                title={plan.title}
                                scriptTitle={plan.scriptTitle}
                                interaction={plan.interaction}
                                badge={plan.status === 'approved' ? tr('✅ 雙方已認可', '✅ Both approved') : tr('⏳ 待確認', '⏳ Awaiting approval')}
                                onViewScript={onViewScript}
                              />
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="space-y-2">
                      <div className="text-xs font-medium text-gray-600">{tr('可以參考的方案', 'Ideas to start from')}</div>
                      {/* Scrolls as admins add more examples. */}
                      <ul className="space-y-2 max-h-72 overflow-y-auto pr-1">
                        {planSamples.map((sample) => (
                          <li key={sample.id}>
                            <PlanOption
                              testId="negotiation-sample-option"
                              checked={linkedSampleIds.includes(sample.id)}
                              onToggle={() => toggleLinkedSample(sample.id)}
                              title={sample.title}
                              scriptTitle={sample.scriptTitle}
                              interaction={sample.interaction}
                              badge={tr('💡 送出時會成為你提出的共同方案', '💡 Becomes a plan you propose when you send')}
                              onViewScript={onViewScript}
                            />
                          </li>
                        ))}
                      </ul>
                    </div>

                    {onOpenPlans && (
                      <button
                        type="button"
                        data-testid="negotiation-manage-plans"
                        onClick={() => { handleClose(); onOpenPlans(); }}
                        className="text-sm text-pink-600 hover:text-pink-700 underline underline-offset-2"
                      >
                        {tr('管理共同方案 →', 'Manage shared plans →')}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex justify-end space-x-3">
                  <button
                    data-testid="intimacy-preview-btn"
                    onClick={() => setCurrentStep('confirm')}
                    disabled={!customMessage.trim()}
                    className="px-6 py-2 bg-pink-500 text-white rounded-lg hover:bg-pink-600 disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors"
                  >
                    {tr('預覽邀請', 'Preview invitation')}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Step: Confirm and Send */}
          {currentStep === 'confirm' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-medium text-gray-900">
                  {isDate
                    ? tr('確認約會邀請', 'Confirm your date invitation')
                    : selectedCategory === 'compliment'
                    ? tr('確認讚美內容', 'Confirm your compliment')
                    : selectedCategory === 'reconciliation'
                    ? tr('確認和解內容', 'Confirm your make-up message')
                    : isNegotiation
                    ? tr('確認討論邀請', 'Confirm your invitation to talk')
                    : tr('確認邀請內容', 'Confirm your invitation')}
                </h4>
                <button onClick={() => setCurrentStep('customize')} className="text-sm text-pink-600 hover:text-pink-700">
                  {tr('編輯內容', 'Edit')}
                </button>
              </div>

              <div className="bg-pink-50 border border-pink-200 rounded-lg p-4">
                <div className="flex items-start space-x-3">
                  {isDate ? (
                    <Calendar className="w-6 h-6 text-pink-500 mt-1 shrink-0" />
                  ) : (
                    <Heart className="w-6 h-6 text-pink-500 mt-1 shrink-0" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-2">
                      <h5 className="font-medium text-gray-900">
                        {isDate
                          ? tr('🍷 你的約會邀請', '🍷 Your date invitation')
                          : selectedCategory === 'compliment'
                          ? tr('你的甜蜜讚美', 'Your sweet compliment')
                          : selectedCategory === 'reconciliation'
                          ? tr('你的真心和解', 'Your heartfelt make-up message')
                          : isNegotiation
                          ? tr('💬 替代方案協商', '💬 Talk about alternatives')
                          : tr('你的親密邀請', 'Your intimacy invitation')}
                      </h5>
                      {isDate && dateTheme && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-white border border-pink-200 text-pink-700">
                          {dateTheme}
                        </span>
                      )}
                    </div>
                    {isRoleplay && selectedScript && (
                      <p className="text-xs text-pink-600 mb-2">{tr('劇本：', 'Script: ')}{selectedScript.title}</p>
                    )}
                    <p className="text-gray-700 whitespace-pre-wrap">{customMessage}</p>
                    {isNegotiation && linkedTitles.length > 0 && (
                      <div className="mt-3 text-sm text-gray-700" data-testid="negotiation-linked-preview">
                        <div className="text-xs text-gray-500 mb-1">{tr('想一起討論的方案', 'Plans to talk about')}</div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {linkedTitles.map((t) => <li key={t}>{t}</li>)}
                        </ul>
                      </div>
                    )}
                    {isDate && dateLocation.trim() && (
                      <div className="mt-3 flex items-center space-x-2 text-sm text-gray-600" data-testid="date-confirm-location">
                        <MapPin className="w-4 h-4 shrink-0" />
                        <span>{tr('約會地點：', 'Location: ')}{dateLocation.trim()}</span>
                      </div>
                    )}
                    {!isNegotiation && requestType === 'scheduled' && scheduledTime && (
                      <div className="mt-2 flex items-center space-x-2 text-sm text-gray-600">
                        <Clock className="w-4 h-4 shrink-0" />
                        <span>{isDate ? tr('約會時間：', 'Date & time: ') : tr('預約時間：', 'Scheduled time: ')}{formatDateTime(localInputToIsoInTz(scheduledTime, tz), tz, { alwaysShowTz: true })}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex justify-end space-x-3">
                <button
                  onClick={handleClose}
                  className="px-6 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  {tr('取消', 'Cancel')}
                </button>
                <button
                  data-testid="intimacy-send-btn"
                  onClick={handleSendRequest}
                  disabled={loading}
                  className="px-6 py-2 bg-pink-500 text-white rounded-lg hover:bg-pink-600 disabled:bg-pink-300 transition-colors flex items-center space-x-2"
                >
                  {loading ? (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                  ) : (
                    <Send className="w-4 h-4" />
                  )}
                  <span>
                    {loading
                      ? tr('發送中...', 'Sending...')
                      : isDate
                      ? tr('發送約會邀請', 'Send date invitation')
                      : selectedCategory === 'compliment'
                      ? tr('發送讚美', 'Send compliment')
                      : selectedCategory === 'reconciliation'
                      ? tr('發送和解', 'Send make-up message')
                      : isNegotiation
                      ? tr('邀請對方一起討論', 'Invite them to talk')
                      : tr('發送邀請', 'Send invitation')}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default IntimacyRequestForm;
