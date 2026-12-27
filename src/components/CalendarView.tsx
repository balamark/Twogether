import React, { useState, useEffect, useRef } from 'react';
import { Camera, MapPin, Play, Clock, Trash2, CalendarDays, List, Plus, ChevronRight, Mail } from 'lucide-react';
import CalendarDatePicker from './CalendarDatePicker';
import InfoHint from './InfoHint';
import { IntimacyStatsCards, CalendarHeatmap } from './AchievementsView';
import { periodDateSet, fertileDateSet, predictedPeriodDateSet, addDays, predictCycle, rhythmDateMap } from '../utils/cycle';
import DayRhythmCard, { type DayStatusPatch } from './DayRhythmCard';
import { formatYmdInTz } from '../utils/datetime';
import { useScrollLock } from '../hooks/useScrollLock';
import { apiService, newRecordClientId } from '../services/api';
import { loadRecordDraft, saveRecordDraft, clearRecordDraft, draftHasContent } from '../utils/recordDraft';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { Button } from './ui/Button';
import DesireGaugeCard, { DesireGaugeCadenceHistory, DesireGaugeDaySection } from './DesireGaugeCard';
import { useDesireGauge } from '../hooks/useDesireGauge';
import { gaugeDays as computeGaugeDays, gaugeInputFor, gaugeNameOf, paletteOf, type GaugeOwner } from '../utils/desireGauge';
import MomentResponseBar from './MomentResponseBar';
import { reactionMeta } from '../content/momentReactions';
import { MomentCheckinCard, CheckinSummary } from './MomentCheckinCard';
import { isCheckinPending } from '../utils/intimacyStats';
import type { CycleRecord, DayStatus, MomentReactionKey, MomentCheckinAnswer } from '../services/api';
import type { IntimateRecord, AuthState, Notification } from '../App';
import { tr, isEnglish } from '../i18n/tr';
import { clientLog } from '../utils/telemetry';

// Image compression helper — pure, canvas-based. Co-located here since the
// calendar record form is its only caller.
const compressImage = (file: File, maxWidth: number = 800, maxHeight: number = 600, quality: number = 0.8): Promise<string> => {
  return new Promise((resolve) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const img = new Image();

    img.onload = () => {
      // Calculate new dimensions
      let { width, height } = img;
      if (width > height) {
        if (width > maxWidth) {
          height = (height * maxWidth) / width;
          width = maxWidth;
        }
      } else {
        if (height > maxHeight) {
          width = (width * maxHeight) / height;
          height = maxHeight;
        }
      }

      canvas.width = width;
      canvas.height = height;

      // Draw and compress
      ctx?.drawImage(img, 0, 0, width, height);
      const compressedDataUrl = canvas.toDataURL('image/jpeg', quality);
      resolve(compressedDataUrl);
    };

    img.src = URL.createObjectURL(file);
  });
};

// Whole calendar days between two YYYY-MM-DD strings (a is the later date).
// Returns null when either input can't be parsed. Used to show how long it had
// been since the previous intimacy when each record was logged.
const daysBetweenYmd = (laterYmd: string, earlierYmd: string): number | null => {
  const a = new Date(laterYmd + 'T00:00:00');
  const b = new Date(earlierYmd + 'T00:00:00');
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round((a.getTime() - b.getTime()) / 86400000);
};

// 「2008年10月5日」/ "Oct 5, 2008". Plain digits: the header used to spell the
// date in Chinese numerals (二〇〇八年十月五日), which was pretty and slow to read.
const formatShortDate = (d: Date): string =>
  isEnglish()
    ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;

// A record's day as 「12月12日 週六」/ "Sat, Dec 12" (year only when it isn't
// this year), instead of the raw 2026-12-12.
const formatRecordDate = (ymd: string): string => {
  const d = new Date(ymd + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return ymd;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  if (isEnglish()) {
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  }
  const wd = '日一二三四五六'[d.getDay()];
  return `${sameYear ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 週${wd}`;
};

// Partner responses newer than this are flagged 新 and counted on the list tab.
// Stored per account (never for guests, whose identity must not be persisted).
const SEEN_KEY = (userId: string) => `momentResponsesSeenAt:${userId}`;
// First visit with nothing stored: only the last week counts as new, so an old
// account doesn't open to a badge of 40.
const FIRST_SEEN_LOOKBACK_MS = 7 * 86400000;
// Refetch records on open / return to the tab, but not more often than this.
const RECORDS_REFRESH_MIN_MS = 20000;
let lastRecordsRefreshAt = 0;

interface CalendarViewProps {
  selectedDate: string;
  setSelectedDate: React.Dispatch<React.SetStateAction<string>>;
  intimateRecords: IntimateRecord[];
  setIntimateRecords: React.Dispatch<React.SetStateAction<IntimateRecord[]>>;
  cycleRecords: CycleRecord[];
  setCycleRecords: React.Dispatch<React.SetStateAction<CycleRecord[]>>;
  authState: AuthState;
  calendarMonth: Date;
  setCalendarMonth: React.Dispatch<React.SetStateAction<Date>>;
  editingRecord: IntimateRecord | null;
  setEditingRecord: React.Dispatch<React.SetStateAction<IntimateRecord | null>>;
  showRecordModal: boolean;
  setShowRecordModal: React.Dispatch<React.SetStateAction<boolean>>;
  setSelectedRecord: React.Dispatch<React.SetStateAction<IntimateRecord | null>>;
  setShowRecordDetail: React.Dispatch<React.SetStateAction<boolean>>;
  setDayPickerDate: React.Dispatch<React.SetStateAction<string | null>>;
  setDayPickerRecords: React.Dispatch<React.SetStateAction<IntimateRecord[]>>;
  setCurrentView: React.Dispatch<React.SetStateAction<string>>;
  addIntimateRecord: (
    date: string,
    time: string,
    mood: string,
    notes?: string,
    photo?: string,
    description?: string,
    duration?: string,
    location?: string,
    roleplayScript?: string,
    activityType?: string,
    opts?: { clientId?: string; fromForm?: boolean },
  ) => Promise<boolean>;
  showNotification: (notification: Omit<Notification, 'id'>) => void;
  /** Sends a 快速回應 (chip and/or sentence) on a record. Optimistic; see App.tsx. */
  setRecordResponse: (
    record: IntimateRecord,
    patch: { reaction?: MomentReactionKey | null; note?: string | null }
  ) => Promise<void>;
  partnerNickname: string;
  showRecordDetails: (recordId: number, opts?: { focusNote?: boolean }) => void;
  openDeleteConfirm: (record: IntimateRecord) => void;
  defaultRoleplayScripts: { title: string }[];
  customScripts: { title: string }[];
  togetherSince: Date | null;
  daysTogether: number;
  primaryTimezone: string;
  onNudgePartner?: () => void;
  /** Consume-once flag: opens the add-record modal once, then clears itself.
   * Lets 今天's "加一筆記錄" CTA open this modal after switching to 我們, since
   * the modal only exists inside this mounted component. */
  autoOpenAddRecord?: boolean;
  onAutoOpenAddRecordConsumed?: () => void;
  /** Consume-once: a 通知中心 tap's love moment (by API id) — switch to 時間軸,
   * scroll to that record and flash it. */
  focusRecordApiId?: string | null;
  onFocusRecordConsumed?: () => void;
}

// How long a deep-linked record stays highlighted after we scroll to it.
const FOCUS_FLASH_MS = 2500;

// Same limits the server checks (routes/love-moments.js FIELD_LIMITS). The
// inputs stop at the limit and show a counter as it gets close, so a long
// entry never bounces off the server.
const RECORD_FIELD_LIMITS = {
  description: 2000,
  notes: 2000,
  location: 200,
  duration: 150,
} as const;

// "320 / 2000" under a field, shown once it's past 80% of the limit.
const CharCount = ({ value, max, testId }: { value: string; max: number; testId: string }) => {
  if (value.length < max * 0.8) return null;
  const atLimit = value.length >= max;
  return (
    <p
      data-testid={testId}
      className={`text-xs mt-1 text-right ${atLimit ? 'text-red-600' : 'text-petal-muted'}`}
    >
      {value.length} / {max}
      {atLimit && tr('（已達上限）', ' (limit reached)')}
    </p>
  );
};

// Calendar / record-keeping view. Defined at module scope (not inside App) so
// its identity is stable across App re-renders — a nested definition would
// remount on every render and wipe the in-progress record form. See issue #41.
const CalendarView = ({
  selectedDate,
  setSelectedDate,
  intimateRecords,
  setIntimateRecords,
  cycleRecords,
  setCycleRecords,
  authState,
  calendarMonth,
  setCalendarMonth,
  editingRecord,
  setEditingRecord,
  showRecordModal,
  setShowRecordModal,
  setSelectedRecord,
  setShowRecordDetail,
  setCurrentView,
  addIntimateRecord,
  showNotification,
  setRecordResponse,
  partnerNickname,
  showRecordDetails,
  openDeleteConfirm,
  defaultRoleplayScripts,
  customScripts,
  togetherSince,
  daysTogether,
  primaryTimezone,
  onNudgePartner,
  autoOpenAddRecord,
  onAutoOpenAddRecordConsumed,
  focusRecordApiId,
  onFocusRecordConsumed,
}: CalendarViewProps) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [viewMode, setViewMode] = useState<'calendar' | 'timeline'>('calendar');

  const getCurrentTime = () => {
    const now = new Date();
    const hours = now.getHours().toString().padStart(2, '0');
    const minutes = now.getMinutes().toString().padStart(2, '0');
    return `${hours}:${minutes}`;
  };

  // Today in the couple's primary timezone, matching the calendar's own day keys.
  const todayYmd = () => formatYmdInTz(new Date(), primaryTimezone);

  // Open the record modal pre-filled for a given day. Shared by the "記錄今天"
  // quick button and the empty-day tap on the calendar so both behave identically.
  const openAddModalForDate = (day: string) => {
    setEditingRecord(null);
    setSelectedDate(day);
    setRecordForm({ date: day, time: getCurrentTime(), mood: '💕', notes: '', description: '', duration: '', location: '', photo: '', roleplayScript: '' });
    setPeriodLengthInput('5');
    setShowRecordModal(true);
  };

  const [recordForm, setRecordForm] = useState(() => {
    if (editingRecord) {
      return {
        date: editingRecord.date,
        time: editingRecord.time,
        mood: editingRecord.mood,
        notes: editingRecord.notes || '',
        description: editingRecord.description || '',
        duration: editingRecord.duration || '',
        location: editingRecord.location || '',
        photo: editingRecord.photo || '',
        roleplayScript: editingRecord.roleplayScript || ''
      };
    }
    return {
      date: selectedDate,
      time: getCurrentTime(),
      mood: '💕',
      notes: '',
      description: '',
      duration: '',
      location: '',
      photo: '',
      roleplayScript: ''
    };
  });

  useEffect(() => {
    if (editingRecord && showRecordModal) {
      setRecordForm({
        date: editingRecord.date,
        time: editingRecord.time,
        mood: editingRecord.mood,
        notes: editingRecord.notes || '',
        description: editingRecord.description || '',
        duration: editingRecord.duration || '',
        location: editingRecord.location || '',
        photo: editingRecord.photo || '',
        roleplayScript: editingRecord.roleplayScript || ''
      });
    }
  }, [editingRecord, showRecordModal]);

  // Same consume-once pattern as EventsView's initialSubView: 今天's "加一筆記錄"
  // CTA sets this after switching to 我們, so it only fires once per request.
  useEffect(() => {
    if (autoOpenAddRecord) {
      openAddModalForDate(todayYmd());
      onAutoOpenAddRecordConsumed?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenAddRecord]);

  // Deep link from 通知中心 (回應／新增／更新了記錄): land on that record in the
  // 回憶列表. Always refetch first: the record may be new, and even one we hold
  // is stale (a 回應 notification would otherwise land on a row that doesn't
  // show the reply yet). Scroll only once the fresh list is in, so a re-render
  // can't cut the smooth scroll short.
  const [highlightRecordApiId, setHighlightRecordApiId] = useState<string | null>(null);
  const [scrollToRecordApiId, setScrollToRecordApiId] = useState<string | null>(null);
  const focusRefetchedRef = useRef<string | null>(null);
  const focusFetchFailedRef = useRef(false);
  const [focusFetchSettled, setFocusFetchSettled] = useState(0);
  useEffect(() => {
    if (!focusRecordApiId) return;
    if (focusRefetchedRef.current !== focusRecordApiId) {
      focusRefetchedRef.current = focusRecordApiId;
      focusFetchFailedRef.current = false;
      lastRecordsRefreshAt = Date.now();
      apiService.getIntimateRecords()
        .then((records) => setIntimateRecords(records))
        .catch((err) => {
          focusFetchFailedRef.current = true;
          lastRecordsRefreshAt = 0;
          clientLog('love_moment.focus_refresh_failed', { message: err instanceof Error ? err.message : String(err) }, 'warn');
          setFocusFetchSettled((n) => n + 1);
        });
      return;
    }
    if (!intimateRecords.some((r) => r.apiId === focusRecordApiId)) {
      focusRefetchedRef.current = null;
      if (focusFetchFailedRef.current) {
        showNotification({
          type: 'error',
          title: tr('無法載入記錄', 'Couldn\'t load your records'),
          message: tr('請檢查網路後重新整理頁面再試一次。', 'Check your connection, then refresh the page and try again.'),
        });
        onFocusRecordConsumed?.();
        return;
      }
      showNotification({
        type: 'info',
        title: tr('找不到這筆記錄', 'Couldn\'t find that record'),
        message: tr(
          '它可能已經被刪除了。其他記錄都在下方的回憶列表裡。',
          'It may have been deleted. Your other records are in Memories below.'
        ),
      });
      setViewMode('timeline');
      onFocusRecordConsumed?.();
      return;
    }
    focusRefetchedRef.current = null;
    // A「剛剛的感覺如何？」tap lands on the survey card, not the timeline row.
    const focused = intimateRecords.find((r) => r.apiId === focusRecordApiId);
    if (focused && isCheckinPending(focused.myCheckin)) {
      setCheckinLater((prev) => prev.filter((id) => id !== focusRecordApiId));
      setScrollToCheckin(true);
      onFocusRecordConsumed?.();
      return;
    }
    setViewMode('timeline');
    setHighlightRecordApiId(focusRecordApiId);
    setScrollToRecordApiId(focusRecordApiId);
    onFocusRecordConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRecordApiId, intimateRecords, focusFetchSettled]);

  // Runs after the commit that switched to 回憶列表, so the row exists to scroll to.
  useEffect(() => {
    if (!scrollToRecordApiId || viewMode !== 'timeline') return;
    const selector = `[data-record-api-id="${CSS.escape(scrollToRecordApiId)}"]`;
    document.querySelector<HTMLElement>(selector)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setScrollToRecordApiId(null);
    // The row sits in a scroll box inside the scrolling page, so this is two
    // smooth scrolls at once, and a window.scrollTo from elsewhere in the same
    // moment (the inbox closing, the nav's scroll reset) cancels the page's
    // half. If the row still isn't on screen once things settle, finish it.
    // (No cleanup: clearing scrollToRecordApiId re-runs this effect at once,
    // which would cancel the check. It's a no-op if the row is gone.)
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= window.innerHeight) el.scrollIntoView({ block: 'center' });
    }, 700);
  }, [scrollToRecordApiId, viewMode]);

  useEffect(() => {
    if (!highlightRecordApiId) return;
    const t = window.setTimeout(() => setHighlightRecordApiId(null), FOCUS_FLASH_MS);
    return () => window.clearTimeout(t);
  }, [highlightRecordApiId]);

  // --- 對方的回應 ----------------------------------------------------------
  // Records used to load once at login, so a 回應 the partner left an hour ago
  // never showed up until a full reload: from their side the tap did nothing.
  // Refetch when this page opens and whenever the tab comes back to the front.
  useEffect(() => {
    const refresh = () => {
      if (Date.now() - lastRecordsRefreshAt < RECORDS_REFRESH_MIN_MS) return;
      lastRecordsRefreshAt = Date.now();
      apiService.getIntimateRecords()
        .then((records) => setIntimateRecords(records))
        .catch((err) => {
          // The list on screen is still valid; a quiet background refresh that
          // fails is logged, not toasted.
          lastRecordsRefreshAt = 0;
          clientLog('love_moment.refresh_failed', { message: err instanceof Error ? err.message : String(err) }, 'warn');
        });
    };
    // A deep link fetches (and then scrolls) on its own; don't race it.
    if (!focusRecordApiId) refresh();
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New partner responses: counted on the 回憶列表 tab and announced by a
  // banner over the calendar (the default view, where records don't show).
  const seenUserId = authState.isGuest ? null : authState.user?.id ?? null;
  const [seenAt, setSeenAt] = useState<number>(() => {
    let stored = NaN;
    try { stored = seenUserId ? Number(localStorage.getItem(SEEN_KEY(seenUserId))) : NaN; } catch { /* private mode */ }
    return Number.isFinite(stored) && stored > 0 ? stored : Date.now() - FIRST_SEEN_LOOKBACK_MS;
  });
  // What counted as "new" when the list was opened, so the 新 tags stay put
  // while you read even though seenAt has already moved on.
  const [listNewSince, setListNewSince] = useState<number | null>(null);
  const partnerResponseAt = (r: IntimateRecord) =>
    r.partnerResponse?.updated_at ? Date.parse(r.partnerResponse.updated_at) : NaN;
  const unseenPartnerResponses = React.useMemo(
    () => intimateRecords
      .filter((r) => partnerResponseAt(r) > seenAt)
      .sort((a, b) => partnerResponseAt(b) - partnerResponseAt(a)),
    [intimateRecords, seenAt]
  );
  useEffect(() => {
    if (viewMode !== 'timeline' || unseenPartnerResponses.length === 0) return;
    setListNewSince((prev) => prev ?? seenAt);
    const latest = Math.max(Date.now(), ...unseenPartnerResponses.map(partnerResponseAt));
    setSeenAt(latest);
    if (seenUserId) {
      try { localStorage.setItem(SEEN_KEY(seenUserId), String(latest)); } catch { /* private mode */ }
    }
    clientLog('love_moment.partner_responses_seen', { count: unseenPartnerResponses.length });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, unseenPartnerResponses.length]);

  const openNewestPartnerResponse = () => {
    const newest = unseenPartnerResponses[0];
    clientLog('love_moment.partner_responses_banner_tap', { count: unseenPartnerResponses.length });
    setViewMode('timeline');
    if (newest?.apiId) {
      setHighlightRecordApiId(newest.apiId);
      setScrollToRecordApiId(newest.apiId);
    }
  };

  // --- 感受小調查 ("剛剛的感覺如何？") -------------------------------------
  // A check-in addressed to me shows as a card above the calendar once it's
  // due (2h after the partner logged the moment). 稍後再說 hides it for this
  // session only; 這次不填 closes it for good.
  const [checkinLater, setCheckinLater] = useState<string[]>([]);
  const [scrollToCheckin, setScrollToCheckin] = useState(false);
  const pendingCheckin = React.useMemo(
    () => intimateRecords
      .filter((r) => r.apiId && !checkinLater.includes(r.apiId) && isCheckinPending(r.myCheckin))
      .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time))[0] ?? null,
    [intimateRecords, checkinLater]
  );
  useEffect(() => {
    if (!scrollToCheckin) return;
    document.querySelector<HTMLElement>('[data-testid="moment-checkin-card"]')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setScrollToCheckin(false);
  }, [scrollToCheckin, pendingCheckin]);

  const patchRecord = (apiId: string, fields: Partial<IntimateRecord>) =>
    setIntimateRecords((prev) => prev.map((r) => (r.apiId === apiId ? { ...r, ...fields } : r)));

  // Optimistic (playbook §R7): the card closes on tap; a failure puts it back
  // with the server's own message.
  const submitCheckin = async (record: IntimateRecord, answer: MomentCheckinAnswer) => {
    if (!record.apiId) return;
    const previous = record.myCheckin ?? null;
    patchRecord(record.apiId, {
      myCheckin: { ...(previous || {}), ...answer, answered_at: new Date().toISOString(), dismissed_at: null },
    });
    showNotification({
      type: 'success',
      title: tr('謝謝你分享 💗', 'Thanks for sharing 💗'),
      message: tr('已經告訴另一半你最喜歡哪裡；月曆下方的滿意度也更新了。', 'We let your partner know what you liked, and the satisfaction stats below the calendar are updated.'),
      duration: 3500,
    });
    try {
      const result = await apiService.answerMomentCheckin(record.apiId, answer);
      patchRecord(record.apiId, { myCheckin: result.my_checkin, partnerCheckin: result.partner_checkin });
    } catch (error) {
      patchRecord(record.apiId, { myCheckin: previous });
      showNotification({
        type: 'error',
        title: tr('感受沒有送出', 'Your answers didn\'t send'),
        message: error instanceof Error && error.message ? error.message : tr('請稍後再試一次，卡片還在月曆上方。', 'Please try again in a moment; the card is still above the calendar.'),
        duration: 6000,
      });
    }
  };

  const dismissCheckin = async (record: IntimateRecord) => {
    if (!record.apiId) return;
    const previous = record.myCheckin ?? null;
    patchRecord(record.apiId, { myCheckin: { ...(previous || {}), dismissed_at: new Date().toISOString() } });
    try {
      await apiService.dismissMomentCheckin(record.apiId);
    } catch (error) {
      // Not worth interrupting for: it just comes back next visit.
      setCheckinLater((prev) => [...prev, record.apiId as string]);
      patchRecord(record.apiId, { myCheckin: previous });
      showNotification({
        type: 'info',
        title: tr('先幫你收起來了', 'Hidden for now'),
        message: error instanceof Error && error.message ? error.message : tr('這次沒關成功，下次打開時還會看到，再按一次 ✕ 就好。', 'It didn\'t close for good this time; tap ✕ again next time you see it.'),
        duration: 4000,
      });
    }
  };

  const recordsByDate = React.useMemo(() => {
    const map = new Map<string, IntimateRecord[]>();
    intimateRecords.forEach(r => {
      const existing = map.get(r.date) || [];
      existing.push(r);
      map.set(r.date, existing);
    });
    return map;
  }, [intimateRecords]);

  const [recordType, setRecordType] = useState<'intimacy' | 'period'>('intimacy');
  // Kept as a raw string so the field can be cleared mid-edit; clamped to 1–14
  // only on blur / submit. A controlled number value made the box impossible to
  // empty and silently clamped every keystroke to a minimum of 1.
  const [periodLengthInput, setPeriodLengthInput] = useState<string>('5');

  // ── New-record draft (src/utils/recordDraft.ts) ───────────────────────────
  // recordClientIdRef: this record's own id, created on the first save and
  // kept until it succeeds, so pressing 保存 again after a failure can never
  // make two records. The draft keeps the typed fields on this device until
  // then, through a reload or closing the app. Guests get no draft.
  const draftUserId = authState.isGuest ? null : authState.user?.id ?? null;
  const recordClientIdRef = useRef<string | null>(null);
  const draftRestoredForOpenRef = useRef(false);
  const [restoredDraft, setRestoredDraft] = useState<{ savedAt: string; hadPhoto: boolean } | null>(null);

  // Opening the add form: bring back an unsaved draft, once per opening.
  useEffect(() => {
    if (!showRecordModal) {
      draftRestoredForOpenRef.current = false;
      setRestoredDraft(null);
      return;
    }
    if (editingRecord || draftRestoredForOpenRef.current) return;
    draftRestoredForOpenRef.current = true;
    const draft = loadRecordDraft(draftUserId);
    if (!draft) return;
    recordClientIdRef.current = draft.clientId;
    setRecordType('intimacy');
    setRecordForm(prev => ({ ...prev, ...draft.form, photo: prev.photo }));
    setRestoredDraft({ savedAt: draft.savedAt, hadPhoto: draft.hadPhoto });
    clientLog('love_moment.draft_restored', { hadPhoto: draft.hadPhoto });
  }, [showRecordModal, editingRecord, draftUserId]);

  // Typing into the add form: keep the draft current (debounced).
  useEffect(() => {
    if (!showRecordModal || editingRecord || recordType === 'period' || !draftUserId) return;
    if (!draftHasContent(recordForm)) return;
    const timer = setTimeout(() => {
      if (!recordClientIdRef.current) recordClientIdRef.current = newRecordClientId();
      const { photo, ...fields } = recordForm;
      saveRecordDraft(draftUserId, recordClientIdRef.current, fields, !!photo);
    }, 400);
    return () => clearTimeout(timer);
  }, [recordForm, showRecordModal, editingRecord, recordType, draftUserId]);

  const discardDraft = () => {
    clearRecordDraft(draftUserId);
    recordClientIdRef.current = null;
    setRestoredDraft(null);
    setRecordForm(prev => ({
      ...prev, notes: '', description: '', duration: '', location: '', photo: '', roleplayScript: '',
    }));
    clientLog('love_moment.draft_discarded');
  };

  // 親密節奏 day card: tapping ANY calendar day opens it. It shows the cycle
  // estimate, the user's 每日狀態, the day's records, and — for a day inside a
  // logged period — the review & undo for that period.
  const [dayCardDate, setDayCardDate] = useState<string | null>(null);
  const [deletingPeriod, setDeletingPeriod] = useState(false);
  // Both modals are `fixed inset-0`; lock the page behind them so taps inside
  // aren't offset on iOS.
  useScrollLock(showRecordModal || !!dayCardDate);

  const cycleEnabled = !!authState.user?.cycle_tracking_enabled;
  const periodDates = React.useMemo(() => cycleEnabled ? periodDateSet(cycleRecords) : undefined, [cycleEnabled, cycleRecords]);
  const fertileDates = React.useMemo(() => cycleEnabled ? fertileDateSet(cycleRecords) : undefined, [cycleEnabled, cycleRecords]);
  const predictedPeriodDates = React.useMemo(() => cycleEnabled ? predictedPeriodDateSet(cycleRecords) : undefined, [cycleEnabled, cycleRecords]);
  // Recomputed from the records themselves, so adding / editing / removing a
  // period immediately moves the estimate and the rhythm shading.
  const cyclePrediction = React.useMemo(() => cycleEnabled ? predictCycle(cycleRecords) : null, [cycleEnabled, cycleRecords]);
  const rhythmDates = React.useMemo(() => cycleEnabled ? rhythmDateMap(cyclePrediction) : undefined, [cycleEnabled, cyclePrediction]);

  // 想要指數 (desire gauge): admin-gated per couple; guests never load it.
  const desireGauge = useDesireGauge(authState.isAuthenticated && !authState.isGuest);
  const gaugeState = desireGauge.data;
  const [gaugeOwner, setGaugeOwner] = useState<GaugeOwner>('partner');
  const recordDateSet = React.useMemo(() => new Set(intimateRecords.map((r) => r.date)), [intimateRecords]);
  const gaugeToday = todayYmd();
  const gaugeRange = React.useMemo(() => {
    const y = calendarMonth.getFullYear();
    const m = calendarMonth.getMonth();
    const pad = (n: number) => String(n).padStart(2, '0');
    const last = new Date(y, m + 1, 0).getDate();
    return { from: addDays(`${y}-${pad(m + 1)}-01`, -7), to: addDays(`${y}-${pad(m + 1)}-${pad(last)}`, 14) };
  }, [calendarMonth]);
  // Which gauge the calendar draws: the partner's by default (it's the one you
  // act on), mine if that's the only one on or I switched to it.
  const shownGaugeOwner: GaugeOwner | null = !gaugeState?.available
    ? null
    : gaugeOwner === 'partner' && gaugeState.partner?.enabled
      ? 'partner'
      : gaugeState.me?.enabled ? 'me' : gaugeState.partner?.enabled ? 'partner' : null;
  const calendarGauge = React.useMemo(() => {
    if (!shownGaugeOwner || !gaugeState) return undefined;
    const input = gaugeInputFor(gaugeState, shownGaugeOwner, recordDateSet);
    const settings = shownGaugeOwner === 'me' ? gaugeState.me : gaugeState.partner;
    if (!input || !settings) return undefined;
    let resetNotes: Map<string, string> | undefined;
    if (shownGaugeOwner === 'me' && gaugeState.me) {
      const byDate = new Map<string, string[]>();
      for (const r of gaugeState.me.resets) {
        const note = (r.note || '').trim();
        if (!note) continue;
        const list = byDate.get(r.reset_date) || [];
        if (!list.includes(note)) list.push(note);
        byDate.set(r.reset_date, list);
      }
      if (byDate.size > 0) {
        resetNotes = new Map([...byDate.entries()].map(([d, list]) => [d, list.join('、')]));
      }
    }
    return {
      days: computeGaugeDays(input, gaugeRange.from, gaugeRange.to, gaugeToday),
      palette: paletteOf(settings.color),
      name: gaugeNameOf(settings),
      resetNotes,
    };
  }, [shownGaugeOwner, gaugeState, recordDateSet, gaugeRange, gaugeToday]);
  const gaugeDayFor = (owner: GaugeOwner, day: string) => {
    const input = gaugeState ? gaugeInputFor(gaugeState, owner, recordDateSet) : null;
    return input ? computeGaugeDays(input, day, day, gaugeToday).get(day) ?? null : null;
  };
  const openGaugeSettings = () => {
    try { sessionStorage.setItem('settingsScrollTo', 'settings-group-intimacy'); } catch { /* storage disabled */ }
    setCurrentView('settings');
  };

  // Maps every YYYY-MM-DD covered by a logged period to its CycleRecord, so a
  // tap on the calendar can find (and offer to undo) the period that owns it.
  const cycleRecordByDate = React.useMemo(() => {
    const map = new Map<string, CycleRecord>();
    for (const r of cycleRecords) {
      for (let i = 0; i < r.lengthDays; i++) {
        map.set(addDays(r.startDate, i), r);
      }
    }
    return map;
  }, [cycleRecords]);
  const dayCardPeriod = dayCardDate ? cycleRecordByDate.get(dayCardDate) ?? null : null;

  // 每日狀態 for the visible month (+ the adjacent-month cells around it):
  // mine, plus only the rows the partner chose to share.
  const [myDayStatuses, setMyDayStatuses] = useState<Map<string, DayStatus>>(() => new Map());
  const [partnerDayStatuses, setPartnerDayStatuses] = useState<Map<string, DayStatus>>(() => new Map());
  const monthKey = `${calendarMonth.getFullYear()}-${calendarMonth.getMonth()}`;
  useEffect(() => {
    let cancelled = false;
    const y = calendarMonth.getFullYear();
    const m = calendarMonth.getMonth();
    const pad = (n: number) => String(n).padStart(2, '0');
    const first = `${y}-${pad(m + 1)}-01`;
    const last = new Date(y, m + 1, 0).getDate();
    const from = addDays(first, -7);
    const to = addDays(`${y}-${pad(m + 1)}-${pad(last)}`, 7);
    apiService.getDayStatuses(from, to)
      .then(({ mine, partner }) => {
        if (cancelled) return;
        // Replace this window's entries (a row cleared elsewhere must vanish),
        // keep other months already loaded.
        setMyDayStatuses(prev => {
          const next = new Map([...prev].filter(([d]) => d < from || d > to));
          for (const r of mine) next.set(r.date, r);
          return next;
        });
        setPartnerDayStatuses(new Map(partner.map(r => [r.date, r])));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Not blocking: the calendar still works, only the status lines are
        // missing. Say so and what to do, as a warning rather than a red error.
        showNotification({ type: 'warning', title: tr('每日狀態暫時載入不了', 'Daily status didn\'t load'), message: (error as Error)?.message || tr('月曆仍可使用；稍後切換月份或重新整理即可再試', 'The calendar still works; switch months or refresh to try again'), duration: 5000 });
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthKey]);

  // Optimistic: the chip lights up immediately; on failure we roll back and
  // say why (playbook §R7).
  const saveDayStatus = async (date: string, patch: DayStatusPatch) => {
    const previous = myDayStatuses.get(date) ?? null;
    const base: DayStatus = previous ?? { date, mood: null, intimacyIntention: null, sharingEnabled: false };
    const optimistic: DayStatus = { ...base, ...patch };
    const empty = optimistic.mood === null && optimistic.intimacyIntention === null;
    const apply = (value: DayStatus | null) => setMyDayStatuses(prev => {
      const next = new Map(prev);
      if (value) next.set(date, value); else next.delete(date);
      return next;
    });
    apply(empty ? null : optimistic);
    try {
      const saved = await apiService.saveDayStatus(date, patch);
      apply(saved);
    } catch (error: unknown) {
      apply(previous);
      showNotification({ type: 'error', title: tr('狀態沒有存到', 'Status not saved'), message: (error as Error)?.message || tr('無法儲存每日狀態，請稍後再試', 'Couldn\'t save your daily status. Please try again in a moment'), duration: 5000 });
    }
  };

  const clearDayStatus = async (date: string) => {
    const previous = myDayStatuses.get(date) ?? null;
    setMyDayStatuses(prev => { const next = new Map(prev); next.delete(date); return next; });
    try {
      await apiService.clearDayStatus(date);
    } catch (error: unknown) {
      if (previous) setMyDayStatuses(prev => new Map(prev).set(date, previous));
      showNotification({ type: 'error', title: tr('沒有清除成功', 'Couldn\'t clear'), message: (error as Error)?.message || tr('無法清除每日狀態，請稍後再試', 'Couldn\'t clear your daily status. Please try again in a moment'), duration: 5000 });
    }
  };

  const handleDeletePeriod = async () => {
    const periodDayRecord = dayCardPeriod;
    if (!periodDayRecord) return;
    // No confirm() here on purpose: the day card this button lives in already
    // IS the confirmation step (it shows the record and asks 「標記錯了嗎？」),
    // and a native dialog stacked on a fixed overlay would be a second blocking
    // modal. The button sits apart from the card's other actions instead.
    // Optimistic (playbook §R7): drop the mark at once (the open day card
    // re-derives from cycleRecords); put the record back if the delete fails.
    const removed = periodDayRecord;
    setCycleRecords(prev => prev.filter(r => r.id !== removed.id));
    setDeletingPeriod(true);
    try {
      await apiService.deleteCycleRecord(removed.id);
      showNotification({ type: 'success', title: tr('已取消', 'Removed'), message: tr('月經紀錄已移除', 'The period record was removed'), duration: 3000 });
    } catch (error: unknown) {
      setCycleRecords(prev => (prev.some(r => r.id === removed.id) ? prev : [...prev, removed]));
      showNotification({ type: 'error', title: tr('移除失敗', 'Couldn\'t remove'), message: (error as Error)?.message || tr('無法移除月經紀錄，請稍後再試', 'Couldn\'t remove the period record. Please try again in a moment'), duration: 5000 });
    } finally {
      setDeletingPeriod(false);
    }
  };

  const handlePhotoUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const compressedImage = await compressImage(file);
      setRecordForm({...recordForm, photo: compressedImage});
    } catch (err) {
      console.error('Failed to upload photo:', err);
      showNotification({
        type: 'error',
        title: tr('照片上傳失敗', 'Photo upload failed'),
        message: tr('請稍後再試', 'Please try again in a moment'),
        duration: 3000
      });
    }
  };

  const handleSubmitRecord = async () => {
    if (!recordForm.date) {
      showNotification({ type: 'error', title: tr('驗證錯誤', 'Check your input'), message: tr('請選擇日期', 'Please choose a date'), duration: 6000 });
      return;
    }

    if (recordType === 'period') {
      const parsedLen = parseInt(periodLengthInput, 10);
      const lengthDays = Number.isNaN(parsedLen) ? 5 : Math.min(14, Math.max(1, parsedLen));
      try {
        const created = await apiService.createCycleRecord({
          startDate: recordForm.date,
          lengthDays,
          notes: recordForm.notes || undefined,
        });
        setCycleRecords(prev => [created, ...prev]);
        showNotification({ type: 'success', title: tr('已儲存', 'Saved'), message: tr('週期紀錄已新增', 'Cycle record added'), duration: 3000 });
      } catch (error: unknown) {
        showNotification({ type: 'error', title: tr('建立失敗', 'Couldn\'t create'), message: (error as Error)?.message || tr('無法建立週期紀錄', 'Couldn\'t create the cycle record'), duration: 5000 });
        return;
      }
      setShowRecordModal(false);
      setEditingRecord(null);
      setRecordType('intimacy');
      setPeriodLengthInput('5');
      return;
    }

    if (!recordForm.time) {
      showNotification({ type: 'error', title: tr('驗證錯誤', 'Check your input'), message: tr('請選擇時間', 'Please choose a time'), duration: 6000 });
      return;
    }

    if (editingRecord) {
      try {
        const updates: Partial<IntimateRecord> = {
          date: recordForm.date,
          time: recordForm.time,
          mood: recordForm.mood,
          notes: recordForm.notes || undefined,
          description: recordForm.description || undefined,
          duration: recordForm.duration || undefined,
          location: recordForm.location || undefined,
          roleplayScript: recordForm.roleplayScript || undefined,
        };

        // Photo change: a newly-picked photo is a base64 `data:` URL — upload it
        // and link it; an emptied field clears the photo; an unchanged URL is
        // left alone. (Previously the edit path ignored the photo entirely, so
        // "更換照片" did nothing.)
        const prevPhoto = editingRecord.photo || '';
        if (recordForm.photo !== prevPhoto) {
          if (recordForm.photo.startsWith('data:')) {
            try {
              const up = await apiService.uploadPhotoDataUrl(recordForm.photo, recordForm.description || undefined);
              updates.photo = up.url;
              updates.photoId = up.id;
            } catch (photoErr) {
              console.error('Photo upload failed:', photoErr);
              showNotification({ type: 'warning', title: tr('照片上傳失敗', 'Photo upload failed'), message: tr('記錄已更新，但照片未能上傳，請稍後再試。', 'The record was updated, but the photo couldn\'t be uploaded. Please try again in a moment.'), duration: 6000 });
            }
          } else if (recordForm.photo === '') {
            updates.photo = '';
            updates.photoId = ''; // '' → NULL server-side, clearing the photo
          }
        }

        await apiService.updateIntimateRecord(editingRecord.apiId!, updates);
        setIntimateRecords(prev => prev.map(r =>
          r.id === editingRecord.id ? { ...r, ...updates } : r
        ));
        showNotification({ type: 'success', title: tr('已更新', 'Updated'), message: tr('記錄已成功更新', 'Record updated'), duration: 3000 });
      } catch (error: unknown) {
        console.error('Error updating record:', error);
        showNotification({ type: 'error', title: tr('更新失敗', 'Couldn\'t update'), message: (error as Error)?.message || tr('無法更新記錄', 'Couldn\'t update the record'), duration: 5000 });
        return;
      }
    } else {
      if (!recordClientIdRef.current) recordClientIdRef.current = newRecordClientId();
      const saved = await addIntimateRecord(
        recordForm.date,
        recordForm.time,
        recordForm.mood,
        recordForm.notes || undefined,
        recordForm.photo,
        recordForm.description || undefined,
        recordForm.duration || undefined,
        recordForm.location || undefined,
        recordForm.roleplayScript || undefined,
        undefined,
        { clientId: recordClientIdRef.current, fromForm: true }
      );
      // Not saved: keep the form open with everything still in it (and in the
      // draft). It used to close and clear here, so one dropped connection
      // threw away everything the person had typed.
      if (!saved) return;
      clearRecordDraft(draftUserId);
      recordClientIdRef.current = null;
    }

    setShowRecordModal(false);
    setEditingRecord(null);
    setRecordForm({
      date: selectedDate,
      time: getCurrentTime(),
      mood: '💕',
      notes: '',
      description: '',
      duration: '',
      location: '',
      photo: '',
      roleplayScript: ''
    });
  };

  // Guard against double-submit: the record-save button had no in-flight lock,
  // so a rapid double-tap created duplicate intimacy/cycle records (and coins).
  const { run: submitRecord, pending: submittingRecord } = useAsyncAction(handleSubmitRecord);

  return (
    <div className="space-y-8">
      {/* One header, not three. The 我們 › 記錄時光 switcher above already names
          the page, so the old eyebrow + big title + section title only said
          「記錄」 three times. What's left is the one thing worth a glance (how
          long you've been together, how many moments you've kept) and the
          primary action. */}
      <header className="flex items-end justify-between gap-4 border-b border-petal-rule pb-6" data-testid="records-header">
        <div className="min-w-0">
          {togetherSince ? (
            <>
              <div className="font-body text-[13px] text-petal-muted flex items-center gap-1.5">
                {tr('在一起第', 'Together for')}
                <InfoHint viewId="record" />
              </div>
              <p className="font-display text-4xl font-light tracking-tight text-petal-ink leading-none mt-1" data-testid="records-days-together">
                {daysTogether.toLocaleString()}
                <span className="font-body text-base text-petal-ink-soft ml-1">{tr('天', daysTogether === 1 ? 'day' : 'days')}</span>
              </p>
              <p className="font-body text-[13px] text-petal-muted mt-2">
                {tr(`${formatShortDate(togetherSince)} 起`, `Since ${formatShortDate(togetherSince)}`)}
                {intimateRecords.length > 0 && tr(` · 已記錄 ${intimateRecords.length} 次`, ` · ${intimateRecords.length} moments kept`)}
              </p>
            </>
          ) : (
            <>
              <div className="font-display text-2xl font-light tracking-tight text-petal-ink flex items-center gap-2">
                {tr('你們的時光', 'Your moments')}
                <InfoHint viewId="record" />
              </div>
              <p className="font-body text-[13px] text-petal-muted mt-1">
                {intimateRecords.length > 0
                  ? tr(`已記錄 ${intimateRecords.length} 次`, `${intimateRecords.length} moments kept`)
                  : tr('留下的每一筆，之後都是你們的回憶', 'Every one you keep becomes a memory')}
              </p>
            </>
          )}
        </div>
        <button
          data-testid="add-record-button"
          onClick={() => openAddModalForDate(todayYmd())}
          className="shrink-0 inline-flex items-center gap-1.5 px-4 py-2.5 rounded-full bg-petal-rose-deep text-white font-body text-sm font-medium shadow-sm hover:opacity-90 active:scale-[0.97] transition"
        >
          <Plus className="w-4 h-4" strokeWidth={2} /> {tr('記錄今天', 'Record today')}
        </button>
      </header>

      {/* Direct entry to 親密邀請紀錄 — complements 記錄時光 (moments kept vs. invitations sent & received). */}
      <button
        type="button"
        data-testid="calendar-intimacy-history-entry"
        onClick={() => setCurrentView('intimacy-history')}
        className="w-full flex items-center gap-3 rounded-2xl border border-petal-rule-soft bg-white px-4 py-3 text-left hover:border-petal-rose transition-colors shadow-soft"
      >
        <span className="w-9 h-9 rounded-xl bg-petal-rose/15 text-petal-rose-deep flex items-center justify-center shrink-0">
          <Mail className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-body text-sm font-medium text-petal-ink">
            {tr('親密邀請紀錄', 'Intimacy invitations')}
          </span>
          <span className="block font-body text-xs text-petal-muted mt-0.5">
            {tr('查看發送與收到的邀請、回覆狀態與約會安排', 'View invitations sent & received, replies, and date plans')}
          </span>
        </span>
        <ChevronRight className="w-4 h-4 text-petal-muted shrink-0" strokeWidth={1.75} aria-hidden="true" />
      </button>

      {pendingCheckin && (
        <MomentCheckinCard
          key={pendingCheckin.apiId}
          record={pendingCheckin}
          recorderNickname={pendingCheckin.recordedByNickname || partnerNickname}
          onSubmit={submitCheckin}
          onDismiss={dismissCheckin}
          onLater={(r) => r.apiId && setCheckinLater((prev) => [...prev, r.apiId as string])}
        />
      )}

      {/* The same records as either a month calendar or a list. Both render
          in THIS slot so flipping the toggle visibly swaps one for the other in
          place. The list used to be called 時間軸, which nobody could place;
          回憶列表 says what it is (every record, newest first) and how it feels. */}
      <div>
        {unseenPartnerResponses.length > 0 && viewMode === 'calendar' && (
          <button
            type="button"
            data-testid="partner-responses-banner"
            onClick={openNewestPartnerResponse}
            className="mb-4 flex w-full items-center gap-3 rounded-2xl border border-petal-rose-soft bg-petal-rose-soft/40 px-4 py-3 text-left transition-colors hover:border-petal-rose"
          >
            <span aria-hidden className="text-2xl leading-none">
              {reactionMeta(unseenPartnerResponses[0].partnerResponse?.reaction)?.emoji ?? '💌'}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-body text-sm font-medium text-petal-ink">
                {tr(
                  `${unseenPartnerResponses[0].partnerResponse?.nickname || partnerNickname} 回應了 ${unseenPartnerResponses.length} 則記錄`,
                  `${unseenPartnerResponses[0].partnerResponse?.nickname || partnerNickname} responded to ${unseenPartnerResponses.length} ${unseenPartnerResponses.length === 1 ? 'record' : 'records'}`,
                )}
              </span>
              <span className="block font-body text-xs text-petal-ink-soft mt-0.5">{tr('點這裡看看 TA 說了什麼', 'Tap to see what they said')}</span>
            </span>
            <ChevronRight className="w-4 h-4 text-petal-rose-deep shrink-0" strokeWidth={1.75} />
          </button>
        )}

        <div className="grid grid-cols-2 rounded-full border border-petal-rule bg-white p-1 mb-3" role="tablist" aria-label={tr('檢視方式', 'View')}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'calendar'}
            data-testid="us-view-toggle-calendar"
            onClick={() => setViewMode('calendar')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium transition-colors ${
              viewMode === 'calendar' ? 'bg-petal-ink text-petal-cream' : 'text-petal-ink-soft hover:text-petal-ink'
            }`}
          >
            <CalendarDays className="w-4 h-4" strokeWidth={1.5} /> {tr('月曆', 'Calendar')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'timeline'}
            data-testid="us-view-toggle-timeline"
            onClick={() => setViewMode('timeline')}
            className={`relative inline-flex items-center justify-center gap-1.5 rounded-full px-4 py-2 text-sm font-medium transition-colors ${
              viewMode === 'timeline' ? 'bg-petal-ink text-petal-cream' : 'text-petal-ink-soft hover:text-petal-ink'
            }`}
          >
            <List className="w-4 h-4" strokeWidth={1.5} /> {tr('回憶列表', 'Memories')}
            {unseenPartnerResponses.length > 0 && viewMode !== 'timeline' && (
              <span
                data-testid="partner-responses-badge"
                className="ml-0.5 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-petal-rose-deep px-1 font-body text-[10px] font-semibold text-white"
              >
                {unseenPartnerResponses.length}
              </span>
            )}
          </button>
        </div>
        <p className="font-body text-xs text-petal-muted mb-4">
          {viewMode === 'calendar'
            ? tr('點任一天看節奏、記下心情或補一筆記錄', 'Tap any day to see the rhythm, log how you feel, or add a record')
            : tr('最新的在最上面。按「回應」讓 TA 知道你的感覺', 'Newest first. Tap React to tell your partner how it felt')}
        </p>

        {viewMode === 'calendar' && (
        <div className="bg-white rounded-md border border-petal-rule p-5 sm:p-6">
          {gaugeState?.available && (
            <DesireGaugeCard
              state={gaugeState}
              owner={gaugeOwner}
              onOwnerChange={setGaugeOwner}
              recordDates={recordDateSet}
              today={gaugeToday}
              partnerNickname={partnerNickname}
              patchMe={desireGauge.patchMe}
              onOpenSettings={openGaugeSettings}
              showNotification={showNotification}
            />
          )}
          <CalendarHeatmap
            data={intimateRecords}
            year={calendarMonth.getFullYear()}
            month={calendarMonth.getMonth()}
            title=""
            showMonthLabels={true}
            periodDates={periodDates}
            predictedPeriodDates={predictedPeriodDates}
            fertileDates={fertileDates}
            onNavigate={(y, m) => setCalendarMonth(new Date(y, m, 1))}
            rhythmDates={rhythmDates}
            gauge={calendarGauge}
            selectedDay={dayCardDate}
            onDaySelect={(day) => setDayCardDate(day)}
          />
        </div>
        )}

        {/* Record List — the 回憶列表 view: it's already reverse-chronological. */}
        {viewMode === 'timeline' && (
        <div>
          {/* Taller than it used to be: each row carries a 回應 bar, and at
              28rem only two records stayed in view. */}
          <div className="max-h-[40rem] overflow-y-auto overflow-x-hidden">
            {(() => {
              const filtered = intimateRecords
                .slice()
                .sort((a, b) => (b.date + 'T' + b.time).localeCompare(a.date + 'T' + a.time));
              return filtered.length > 0 ? filtered.map((record, idx) => {
                // filtered is sorted newest-first, so the previous intimacy is the
                // next item. Show how many days apart it was from that one.
                const prev = filtered[idx + 1];
                const gapDays = prev ? daysBetweenYmd(record.date, prev.date) : null;
                const responseIsNew = listNewSince !== null && partnerResponseAt(record) > listNewSince;
                return (
                <article
                  key={record.id}
                  data-record-api-id={record.apiId}
                  data-testid={`timeline-record-${record.apiId ?? record.id}`}
                  onClick={() => showRecordDetails(record.id)}
                  className={`group grid grid-cols-[28px_1fr_auto] gap-3 py-5 cursor-pointer hover:bg-petal-cream-2/40 -mx-2 px-2 transition-colors ${
                    idx === 0 ? '' : 'border-t border-petal-rule-soft'
                  } ${highlightRecordApiId && record.apiId === highlightRecordApiId ? 'bg-petal-cream-2 ring-2 ring-petal-rose/60 rounded-md' : ''}`}
                >
                  <div className="text-xl mt-0.5 text-center leading-none" aria-hidden>
                    {record.mood}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-body text-[13px] text-petal-muted mb-1">
                      <span>{formatRecordDate(record.date)} · {record.time}</span>
                      {gapDays !== null && (
                        <span
                          className="rounded-full bg-petal-cream-2 px-2 py-px text-[11px] text-petal-ink-soft"
                          data-testid="intimacy-gap-days"
                          title={tr('和上一次相隔的天數', 'Days since the previous one')}
                        >
                          {gapDays === 0 ? tr('同一天', 'same day') : tr(`隔 ${gapDays} 天`, `${gapDays} ${gapDays === 1 ? 'day' : 'days'} later`)}
                        </span>
                      )}
                    </div>
                    {record.description && (
                      <p className="font-body text-[15px] leading-relaxed text-petal-ink mb-1.5">
                        {record.description}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2 text-[11px] text-petal-muted mt-1.5">
                      {record.duration && (
                        <span className="inline-flex items-start max-w-full px-2.5 py-0.5 border border-petal-rule rounded-md">
                          <Clock className="w-3 h-3 mr-1 mt-[3px] flex-shrink-0" />
                          <span className="break-words leading-snug">{record.duration}</span>
                        </span>
                      )}
                      {record.location && (
                        <span className="inline-flex items-start max-w-full px-2.5 py-0.5 border border-petal-rule rounded-md">
                          <MapPin className="w-3 h-3 mr-1 mt-[3px] flex-shrink-0" />
                          <span className="break-words leading-snug">{record.location}</span>
                        </span>
                      )}
                      {record.roleplayScript && (
                        <span className="inline-flex items-start max-w-full px-2.5 py-0.5 border border-petal-sage/60 bg-petal-sage/10 text-petal-sage-deep rounded-md">
                          <Play className="w-3 h-3 mr-1 mt-[3px] flex-shrink-0" />
                          <span className="break-words leading-snug">{record.roleplayScript}</span>
                        </span>
                      )}
                    </div>
                    {record.notes && (
                      <p className="font-display italic font-light text-sm text-petal-ink-soft mt-2.5 pl-3 border-l border-petal-rose-soft leading-relaxed">
                        "{record.notes}"
                      </p>
                    )}
                    <CheckinSummary checkin={record.partnerCheckin} who={tr(`${partnerNickname}的感受`, `${partnerNickname} felt`)} />
                    <CheckinSummary checkin={record.myCheckin} who={tr('你的感受', 'You felt')} />
                    {record.photo && (
                      <img
                        src={record.photo}
                        alt={tr("記憶照片", 'Memory photo')}
                        className="mt-3 w-24 h-24 rounded-md object-contain bg-petal-cream-2 border border-petal-rule"
                      />
                    )}
                    {/* Answer a record right from the list: 回應 opens the emoji
                        tray, 說一句 opens the record with the note editor ready.
                        Both stop propagation; everything else opens the record. */}
                    <MomentResponseBar
                      record={record}
                      partnerConnected={authState.partnerConnected}
                      partnerNickname={partnerNickname}
                      variant="row"
                      onRespond={setRecordResponse}
                      onOpenNote={() => showRecordDetails(record.id, { focusNote: true })}
                      partnerResponseIsNew={responseIsNew}
                      timezone={primaryTimezone}
                    />
                  </div>
                  <div className="flex items-start pt-1">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); openDeleteConfirm(record); }}
                      aria-label={tr('刪除這筆記錄', 'Delete this record')}
                      data-testid={`timeline-record-delete-${record.apiId ?? record.id}`}
                      // Touch screens have no hover, so a hover-only button was
                      // invisible on phones. Always shown (muted) where hover
                      // doesn't exist; desktop keeps the reveal-on-hover. The
                      // confirm dialog guards the actual delete.
                      className="-m-1.5 p-2.5 rounded-full text-petal-muted/70 hover:text-red-500 hover:bg-red-50 focus-visible:opacity-100 transition-all [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100"
                    >
                      <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                    </button>
                  </div>
                </article>
                );
              }) : (
                <div className="border border-dashed border-petal-rule rounded-md py-10 px-6 text-center" data-testid="records-empty-state">
                  <p className="font-display italic font-light text-base text-petal-muted">
                    {tr('還沒有記錄：留下的每一筆，之後都是你們的回憶', 'No records yet. Every one you leave becomes a memory later')}
                  </p>
                  <p className="text-xs text-petal-ink-soft mt-2 leading-relaxed max-w-xs mx-auto">
                    {tr('記下親密時光與心情，月曆會看見你們的節奏；太久沒互動時，也會溫柔提醒彼此多關心。', 'Record intimate moments and moods, and the calendar shows your rhythm. If it\'s been a while, it gently reminds you both to check in.')}
                  </p>
                  <button
                    type="button"
                    data-testid="records-empty-add"
                    onClick={() => setShowRecordModal(true)}
                    className="mt-4 px-4 py-2 rounded-full bg-petal-rose-deep text-white text-sm font-medium shadow-sm hover:opacity-90 active:scale-[0.98] transition"
                  >
                    {tr('＋ 記下第一筆時光', '+ Record your first moment')}
                  </button>
                </div>
              );
            })()}
          </div>
        </div>
        )}
      </div>

      {/* Desire gauge monthly cadence history */}
      {gaugeState?.available && shownGaugeOwner && (
        <DesireGaugeCadenceHistory
          state={gaugeState}
          owner={gaugeOwner}
          recordDates={recordDateSet}
          today={gaugeToday}
          partnerNickname={partnerNickname}
        />
      )}

      {/* Intimacy stats — follow the month the calendar is showing */}
      <IntimacyStatsCards
        records={intimateRecords}
        year={calendarMonth.getFullYear()}
        month={calendarMonth.getMonth()}
        birthDate={authState.user?.birth_date}
        onOpenSettings={() => setCurrentView('settings')}
        onNudgePartner={onNudgePartner}
        partnerConnected={authState.partnerConnected}
        showNotification={showNotification}
      />

      {/* Enhanced Record Modal */}
      {showRecordModal && (
        <div className="fixed inset-0 bg-petal-ink/40 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-petal-cream rounded-md shadow-petal max-w-2xl w-full max-h-[min(90vh,calc(100dvh-80px))] overflow-y-auto overscroll-contain border border-petal-rule">
            <div className="p-5 sm:p-6">
              <div className="flex justify-between items-end mb-5 pb-4 border-b border-petal-rule">
                <div>
                  <div className="font-body text-[11px] font-medium uppercase tracking-[0.16em] text-petal-muted mb-2">
                    — {editingRecord ? tr('編輯記錄', 'Edit record') : tr('新的記錄', 'New record')}
                  </div>
                  <h3 data-testid="record-modal-heading" className="font-display text-3xl font-light tracking-tight text-petal-ink">
                    {editingRecord ? tr('編輯', 'Edit ') : tr('記錄', 'Record ')}<em className="not-italic font-light italic text-pink-600">{recordType === 'period' ? tr('月經', 'period') : tr('親密時光', 'intimate moment')}</em>
                  </h3>
                </div>
                <button
                  onClick={() => { setShowRecordModal(false); setEditingRecord(null); }}
                  data-testid="record-modal-close-button"
                  className="text-petal-muted hover:text-petal-ink text-2xl font-light transition-colors leading-none"
                >
                  ×
                </button>
              </div>

              {restoredDraft && !editingRecord && (
                <div
                  data-testid="record-draft-restored"
                  className="mb-4 flex items-start justify-between gap-3 rounded-md border border-petal-rule bg-petal-cream-2 px-3 py-2.5"
                >
                  <p className="text-sm text-petal-ink leading-relaxed">
                    {tr('已帶回你上次還沒保存的內容，確認後按「保存記錄」就好。', 'We brought back what you hadn\'t saved last time. Check it and press "Save record".')}
                    {restoredDraft.hadPhoto && (
                      <span className="block text-xs text-petal-muted mt-0.5">
                        {tr('照片沒有一起保留，需要的話請重新選一次。', 'The photo wasn\'t kept; pick it again if you want it.')}
                      </span>
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={discardDraft}
                    data-testid="record-draft-discard"
                    className="shrink-0 text-xs text-petal-muted underline underline-offset-2 hover:text-petal-ink"
                  >
                    {tr('清空重寫', 'Start over')}
                  </button>
                </div>
              )}

              <div className="space-y-3">
                {/* Event type — only when cycle tracking is opted in and creating a new record */}
                {cycleEnabled && !editingRecord && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">{tr('事件類型', 'Type')}</label>
                    <div className="inline-flex rounded-md border border-petal-rule overflow-hidden" role="tablist">
                      <button
                        type="button"
                        data-testid="record-type-intimacy"
                        onClick={() => setRecordType('intimacy')}
                        className={`px-4 py-2 text-sm font-display italic transition-colors ${recordType === 'intimacy' ? 'bg-petal-ink text-petal-cream' : 'bg-white text-petal-ink hover:bg-petal-cream-2'}`}
                      >{tr('親密時光', 'Intimate moment')}</button>
                      <button
                        type="button"
                        data-testid="record-type-period"
                        onClick={() => setRecordType('period')}
                        className={`px-4 py-2 text-sm font-display italic transition-colors border-l border-petal-rule ${recordType === 'period' ? 'bg-red-500 text-white' : 'bg-white text-petal-ink hover:bg-petal-cream-2'}`}
                      >{tr('月經', 'Period')}</button>
                    </div>
                  </div>
                )}

                {/* Basic Info */}
                <div className="space-y-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">{recordType === 'period' ? tr('週期開始日', 'Cycle start date') : tr('日期選擇', 'Date')}</label>
                    <CalendarDatePicker
                      selectedDate={recordForm.date}
                      onDateSelect={(date) => setRecordForm({...recordForm, date})}
                      primaryTimezone={primaryTimezone}
                    />
                  </div>
                  {recordType === 'period' && (
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">{tr('月經天數', 'Period length (days)')}</label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={periodLengthInput}
                        onChange={(e) => {
                          // Accept only digits, keep it as a free string (incl. empty)
                          // so the field can be fully cleared; clamp on blur instead.
                          setPeriodLengthInput(e.target.value.replace(/[^0-9]/g, '').slice(0, 2));
                        }}
                        onBlur={() => {
                          const v = parseInt(periodLengthInput, 10);
                          setPeriodLengthInput(String(Number.isNaN(v) ? 5 : Math.min(14, Math.max(1, v))));
                        }}
                        data-testid="record-period-length-input"
                        className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500"
                      />
                      <p className="text-xs text-petal-muted mt-1">{tr('1–14 天，預設 5 天。', '1–14 days, 5 by default.')}</p>
                    </div>
                  )}
                </div>

                {recordType !== 'period' && (
                <>
                {/* Photo Upload — compact */}
                <div>
                  <div className="flex items-center gap-3 flex-wrap">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      data-testid="record-photo-upload-button"
                      className="inline-flex items-center gap-2 px-3 py-2 border border-petal-rule rounded-md text-sm text-petal-ink hover:bg-petal-cream-2 transition-colors"
                    >
                      <Camera className="w-4 h-4" />
                      {recordForm.photo ? tr('更換照片', 'Change photo') : tr('上傳照片 (可選)', 'Upload a photo (optional)')}
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handlePhotoUpload}
                      className="hidden"
                    />
                    {recordForm.photo && (
                      <div className="relative">
                        <img
                          src={recordForm.photo}
                          alt={tr("記憶照片", 'Memory photo')}
                          className="w-16 h-16 object-cover rounded-md border border-petal-rule"
                        />
                        <button
                          type="button"
                          onClick={() => setRecordForm({...recordForm, photo: ''})}
                          aria-label={tr("移除照片", 'Remove photo')}
                          className="absolute -top-1.5 -right-1.5 bg-red-500 text-white rounded-full w-5 h-5 text-xs leading-none flex items-center justify-center"
                        >
                          ×
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Description and Details */}
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">{tr('描述你們做了什麼', 'Describe what you did')}</label>
                  <textarea
                    value={recordForm.description}
                    onChange={(e) => setRecordForm({...recordForm, description: e.target.value})}
                    placeholder={tr("分享這個美好時光的細節...", 'Share the details of this lovely moment...')}
                    maxLength={RECORD_FIELD_LIMITS.description}
                    data-testid="record-description-input"
                    className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500 h-16"
                  />
                  <CharCount value={recordForm.description} max={RECORD_FIELD_LIMITS.description} testId="record-description-count" />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    <MapPin className="w-4 h-4 inline mr-2" />
                    {tr('地點', 'Place')}
                  </label>
                  <input
                    type="text"
                    value={recordForm.location}
                    onChange={(e) => setRecordForm({...recordForm, location: e.target.value})}
                    placeholder={tr("例如：臥室、客廳", 'e.g. bedroom, living room')}
                    maxLength={RECORD_FIELD_LIMITS.location}
                    data-testid="record-location-input"
                    className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500"
                  />
                  <CharCount value={recordForm.location} max={RECORD_FIELD_LIMITS.location} testId="record-location-count" />
                </div>

                {/* Duration — editable so the roleplay default (15-30分鐘) can be changed */}
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    <Clock className="w-4 h-4 inline mr-2" />
                    {tr('時長 (可選)', 'Duration (optional)')}
                  </label>
                  <input
                    type="text"
                    value={recordForm.duration}
                    onChange={(e) => setRecordForm({...recordForm, duration: e.target.value})}
                    placeholder={tr("例如：15-30分鐘", 'e.g. 15–30 min')}
                    maxLength={RECORD_FIELD_LIMITS.duration}
                    data-testid="record-duration-input"
                    className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500"
                  />
                  <CharCount value={recordForm.duration} max={RECORD_FIELD_LIMITS.duration} testId="record-duration-count" />
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {[tr('15-30分鐘', '15–30 min'), tr('30-60分鐘', '30–60 min'), tr('1小時以上', 'Over 1 hour')].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setRecordForm({...recordForm, duration: preset})}
                        data-testid={`record-duration-preset-${preset}`}
                        className={`px-2.5 py-1 rounded-full border font-body text-xs transition-colors ${
                          recordForm.duration === preset
                            ? 'border-pink-500 bg-pink-50 text-pink-700'
                            : 'border-petal-rule text-petal-muted hover:border-petal-ink hover:text-petal-ink'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Roleplay Script Reference */}
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    <Play className="w-4 h-4 inline mr-2" />
                    {tr('角色扮演劇本 (可選)', 'Role-play script (optional)')}
                  </label>
                  <select
                    value={recordForm.roleplayScript}
                    onChange={(e) => setRecordForm({...recordForm, roleplayScript: e.target.value})}
                    data-testid="record-roleplay-select"
                    className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500"
                  >
                    <option value="">{tr('未使用劇本', 'No script')}</option>
                    {/* Default scripts */}
                    {defaultRoleplayScripts.map((script, index) => (
                      <option key={`default-${index}`} value={script.title}>{script.title}</option>
                    ))}
                    {/* Custom scripts */}
                    {customScripts.map((script, index) => (
                      <option key={`custom-${index}`} value={script.title}>{script.title} {tr('(自定義)', '(custom)')}</option>
                    ))}
                  </select>
                </div>

                </>
                )}

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">{tr('備註', 'Notes')}</label>
                  <textarea
                    value={recordForm.notes}
                    onChange={(e) => setRecordForm({...recordForm, notes: e.target.value})}
                    placeholder={tr("記錄這個特別時刻的感受...", 'Record how this special moment felt...')}
                    maxLength={RECORD_FIELD_LIMITS.notes}
                    data-testid="record-notes-input"
                    className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-pink-500 h-16"
                  />
                  <CharCount value={recordForm.notes} max={RECORD_FIELD_LIMITS.notes} testId="record-notes-count" />
                </div>
              </div>

              <div className="flex space-x-3 mt-6 pt-4 border-t border-petal-rule">
                <button
                  onClick={() => { setShowRecordModal(false); setEditingRecord(null); }}
                  disabled={submittingRecord}
                  data-testid="record-cancel-button"
                  className="flex-1 px-4 py-3 border border-petal-rule text-petal-ink rounded-md hover:bg-petal-cream-2 transition-colors font-body text-sm disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {tr('取消', 'Cancel')}
                </button>
                <Button
                  onClick={submitRecord}
                  loading={submittingRecord}
                  loadingText={editingRecord ? tr('更新中…', 'Updating…') : tr('保存中…', 'Saving…')}
                  data-testid="record-submit-button"
                  className="flex-1 px-4 py-3 text-base"
                >
                  {editingRecord ? tr('更新記錄', 'Update record') : tr('保存記錄', 'Save record')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {dayCardDate && (
        <DayRhythmCard
          date={dayCardDate}
          todayYmd={todayYmd()}
          onClose={() => setDayCardDate(null)}
          cycleEnabled={cycleEnabled}
          prediction={cyclePrediction}
          dayRecords={(recordsByDate.get(dayCardDate) || []).slice().sort((a, b) => b.time.localeCompare(a.time))}
          onOpenRecord={(record) => {
            setDayCardDate(null);
            setSelectedRecord(record);
            setShowRecordDetail(true);
          }}
          onAddRecord={(day) => {
            setDayCardDate(null);
            openAddModalForDate(day);
          }}
          periodRecord={dayCardPeriod}
          onDeletePeriod={handleDeletePeriod}
          deletingPeriod={deletingPeriod}
          myStatus={myDayStatuses.get(dayCardDate) ?? null}
          partnerStatus={partnerDayStatuses.get(dayCardDate) ?? null}
          partnerConnected={authState.partnerConnected}
          partnerNickname={partnerNickname}
          onSaveStatus={saveDayStatus}
          onClearStatus={clearDayStatus}
          extraSection={gaugeState?.available ? (
            <DesireGaugeDaySection
              date={dayCardDate}
              state={gaugeState}
              partnerNickname={partnerNickname}
              myDay={gaugeDayFor('me', dayCardDate)}
              partnerDay={gaugeDayFor('partner', dayCardDate)}
              patchMe={desireGauge.patchMe}
              showNotification={showNotification}
            />
          ) : null}
        />
      )}

    </div>
  );
};

export default CalendarView;
