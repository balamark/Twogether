import React, { useState, useEffect, useRef } from 'react';
import { Camera, MapPin, Play, Clock, Trash2, LayoutGrid, ListTree } from 'lucide-react';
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
import MomentResponseBar from './MomentResponseBar';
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

// Chinese-numeral date formatter for editorial meta lines. e.g. 二〇二五年九月七日
const toChineseNum = (n: number): string => {
  const cn = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n < 10) return cn[n];
  if (n < 20) return n === 10 ? '十' : `十${cn[n - 10]}`;
  if (n < 30) return n === 20 ? '二十' : `二十${cn[n - 20]}`;
  return n === 30 ? '三十' : `三十${cn[n - 30]}`;
};
const chineseYear = (y: number): string =>
  y.toString().split('').map(c => '〇一二三四五六七八九'[parseInt(c, 10)]).join('');
const formatChineseDate = (d: Date): string =>
  isEnglish()
    ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
    : `${chineseYear(d.getFullYear())}年${toChineseNum(d.getMonth() + 1)}月${toChineseNum(d.getDate())}日`;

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
  showRecordDetails: (recordId: number) => void;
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
  // 時間軸. Records are loaded once at login, so one the partner just made may
  // not be here yet — refetch once before saying it's gone.
  const [highlightRecordApiId, setHighlightRecordApiId] = useState<string | null>(null);
  const [scrollToRecordApiId, setScrollToRecordApiId] = useState<string | null>(null);
  const focusRefetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusRecordApiId) return;
    if (!intimateRecords.some((r) => r.apiId === focusRecordApiId)) {
      if (focusRefetchedRef.current !== focusRecordApiId) {
        focusRefetchedRef.current = focusRecordApiId;
        apiService.getIntimateRecords()
          .then((records) => setIntimateRecords(records))
          .catch((err) => {
            focusRefetchedRef.current = null;
            showNotification({
              type: 'error',
              title: tr('無法載入記錄', 'Couldn\'t load your records'),
              message: err instanceof Error
                ? err.message
                : tr('請檢查網路後重新整理頁面再試一次。', 'Check your connection, then refresh the page and try again.'),
            });
            onFocusRecordConsumed?.();
          });
        return;
      }
      focusRefetchedRef.current = null;
      showNotification({
        type: 'info',
        title: tr('找不到這筆記錄', 'Couldn\'t find that record'),
        message: tr(
          '它可能已經被刪除了。其他記錄都在下方的時間軸裡。',
          'It may have been deleted. Your other records are in the timeline below.'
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
  }, [focusRecordApiId, intimateRecords]);

  // Runs after the commit that switched to 時間軸, so the row exists to scroll to.
  useEffect(() => {
    if (!scrollToRecordApiId || viewMode !== 'timeline') return;
    document
      .querySelector<HTMLElement>(`[data-record-api-id="${CSS.escape(scrollToRecordApiId)}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setScrollToRecordApiId(null);
  }, [scrollToRecordApiId, viewMode]);

  useEffect(() => {
    if (!highlightRecordApiId) return;
    const t = window.setTimeout(() => setHighlightRecordApiId(null), FOCUS_FLASH_MS);
    return () => window.clearTimeout(t);
  }, [highlightRecordApiId]);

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
    <div className="space-y-10">
      <div className="border-b border-petal-rule pb-7">
        <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-6">
          <div>
            <div className="font-body text-[11px] font-medium uppercase tracking-[0.18em] text-petal-muted mb-3">
              {tr('— A · 記錄', '— A · Records')}
            </div>
            <div className="flex items-center gap-2">
              <h2 className="font-display text-4xl md:text-5xl font-light tracking-tight text-petal-ink leading-[1.05]">
                {tr('記錄', 'Record')}<em className="not-italic font-light italic text-pink-600">{tr('時光', ' moments')}</em>
              </h2>
              <InfoHint viewId="record" />
            </div>
            <p className="mt-3 font-body text-sm text-petal-muted leading-relaxed max-w-md">
              {tr('記下親密時光與心情，月曆會看見你們的節奏。', 'Record intimate moments and moods, and the calendar shows your rhythm.')}
            </p>
          </div>
          <div className="text-left md:text-right font-body text-sm text-petal-muted leading-relaxed">
            {togetherSince ? (
              <>
                <strong className="block text-petal-ink font-display font-semibold text-base tracking-tight mb-0.5">
                  {daysTogether} days together
                </strong>
                {tr('自', 'since ')}{formatChineseDate(togetherSince)}
              </>
            ) : (
              <span className="font-display italic">{tr('— 開始你們的旅程 —', '— Begin your journey —')}</span>
            )}
          </div>
        </div>
      </div>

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

      {/* 一起走過的每一天 — the same records as either a month heatmap or a
          chronological list. Both modes render in THIS slot (and share the
          header + 記錄今天 button) so flipping the toggle visibly swaps one view
          for the other in place, rather than making the calendar vanish and the
          list appear somewhere far below the stats cards. */}
      <div>
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 mb-5">
          <div>
            <h3 className="font-display text-2xl font-medium tracking-tight text-petal-ink">
              {viewMode === 'calendar' ? (
                <>{tr('你們的', 'Your ')}<em className="not-italic font-light italic text-pink-600">{tr('節奏', 'rhythm')}</em></>
              ) : (
                <>{tr('親密', 'Intimacy')}<em className="not-italic font-light italic text-pink-600">{tr('記錄', ' records')}</em></>
              )}
            </h3>
            <p className="mt-1 font-body text-sm text-petal-muted">
              {viewMode === 'calendar'
                ? tr('點任一天看節奏、記錄心情或新增紀錄', 'Tap any day to see the rhythm, log how you feel, or add a record')
                : tr(`一起走過的每一天，共 ${intimateRecords.length} 次`, `Every day you've shared, ${intimateRecords.length} times in all`)}
            </p>
          </div>
          <button
            data-testid="add-record-button"
            onClick={() => openAddModalForDate(todayYmd())}
            className="self-start sm:self-auto inline-flex items-center gap-1.5 px-5 py-2.5 bg-petal-ink text-petal-cream rounded-md font-display italic text-base hover:bg-pink-700 transition-colors"
          >
            <span className="text-lg leading-none">{tr('＋', '+')}</span> {tr('記錄今天', 'Record today')}
          </button>
        </div>

        <div className="inline-flex rounded-full border border-petal-rule overflow-hidden mb-5" role="tablist" aria-label={tr("檢視方式", 'View')}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'calendar'}
            data-testid="us-view-toggle-calendar"
            onClick={() => setViewMode('calendar')}
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium transition-colors ${
              viewMode === 'calendar' ? 'bg-petal-ink text-petal-cream' : 'bg-transparent text-petal-ink-soft hover:text-petal-ink'
            }`}
          >
            <LayoutGrid className="w-3.5 h-3.5" strokeWidth={1.5} /> {tr('月曆', 'Calendar')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'timeline'}
            data-testid="us-view-toggle-timeline"
            onClick={() => setViewMode('timeline')}
            className={`inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium border-l border-petal-rule transition-colors ${
              viewMode === 'timeline' ? 'bg-petal-ink text-petal-cream' : 'bg-transparent text-petal-ink-soft hover:text-petal-ink'
            }`}
          >
            <ListTree className="w-3.5 h-3.5" strokeWidth={1.5} /> {tr('時間軸', 'Timeline')}
          </button>
        </div>

        {viewMode === 'calendar' && (
        <div className="bg-white rounded-md border border-petal-rule p-5 sm:p-6">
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
            selectedDay={dayCardDate}
            onDaySelect={(day) => setDayCardDate(day)}
          />
        </div>
        )}

        {/* Record List — the Timeline view: it's already reverse-chronological. */}
        {viewMode === 'timeline' && (
        <div>
          {/* The section header above already names this view and its count. */}
          {/* Taller than it used to be: each row now carries a 快速回應 strip
              (~190px vs ~130px), and at 28rem only two records stayed in view. */}
          <div className="max-h-[36rem] overflow-y-auto overflow-x-hidden">
            {(() => {
              const filtered = intimateRecords
                .slice()
                .sort((a, b) => (b.date + 'T' + b.time).localeCompare(a.date + 'T' + a.time));
              return filtered.length > 0 ? filtered.map((record, idx) => {
                // filtered is sorted newest-first, so the previous intimacy is the
                // next item. Show how many days apart it was from that one.
                const prev = filtered[idx + 1];
                const gapDays = prev ? daysBetweenYmd(record.date, prev.date) : null;
                return (
                <article
                  key={record.id}
                  data-record-api-id={record.apiId}
                  data-testid={`timeline-record-${record.apiId ?? record.id}`}
                  onClick={() => showRecordDetails(record.id)}
                  className={`group grid grid-cols-[40px_1fr_auto] gap-5 py-5 cursor-pointer hover:bg-petal-cream-2/40 -mx-2 px-2 transition-colors ${
                    idx === 0 ? '' : 'border-t border-petal-rule-soft'
                  } ${highlightRecordApiId && record.apiId === highlightRecordApiId ? 'bg-petal-cream-2 ring-2 ring-petal-rose/60 rounded-md' : ''}`}
                >
                  <div className="text-base opacity-70 saturate-75 mt-1 text-center leading-none">
                    {record.mood}
                  </div>
                  <div className="min-w-0">
                    <div className="font-display italic font-light text-sm text-petal-muted mb-1">
                      {record.date} · {record.time}
                      {gapDays !== null && (
                        <span className="text-petal-rose-deep" data-testid="intimacy-gap-days">
                          {' '}{tr('· 距上次相隔', '·  ')} {gapDays} {tr('天', ' days since the last')}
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
                    {/* One tap is all it takes to answer a record — no need to
                        open it first. The four words stop propagation so the
                        row's own onClick doesn't fire; everything else here still
                        opens the record. */}
                    <MomentResponseBar
                      record={record}
                      partnerConnected={authState.partnerConnected}
                      partnerNickname={partnerNickname}
                      variant="row"
                      onRespond={setRecordResponse}
                      timezone={primaryTimezone}
                    />
                  </div>
                  <div className="flex items-start pt-1">
                    <button
                      onClick={(e) => { e.stopPropagation(); openDeleteConfirm(record); }}
                      className="opacity-0 group-hover:opacity-100 text-petal-muted hover:text-red-500 transition-all p-1 rounded"
                    >
                      <Trash2 className="w-4 h-4" />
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
        />
      )}

    </div>
  );
};

export default CalendarView;
