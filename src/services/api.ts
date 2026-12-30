import axios from 'axios';
import { guestAdapter } from '../guest/guestApi';
import { currentUserId } from '../guest/guestMode';
import { formatYmdInTz, browserTz } from '../utils/datetime';
import { setLastRequestId, clientLog } from '../utils/telemetry';
import { startApiTimer, recordApiTiming } from '../utils/perf';
import { clearQueryCache, invalidateQueries } from './queryCache';
import { cachingAdapter, clearResponseCache } from './responseCache';
import { tr, getLocale } from '../i18n/tr';
import type { DesireGaugeState, MyGauge } from '../utils/desireGauge';
import { unsubscribeThisDevice } from './webPush';

// Opt a single request OUT of the global `billing:limit-reached` → paywall
// redirect on a 429. For calls where the AI is an optional convenience rather
// than the feature itself (e.g. the closure composer's 幫我想一個: the user's
// commitment is theirs to write with or without AI), hijacking them to the
// upgrade view mid-flow destroys their in-progress work. Those callers pass
// `{ skipBillingRedirect: true }` and handle the 429 locally instead.
declare module 'axios' {
  export interface AxiosRequestConfig {
    skipBillingRedirect?: boolean;
    /** Set on the one automatic retry of a failed GET (see the interceptor). */
    _retried?: boolean;
  }
}

// API Configuration - Always use relative URLs for single server
const API_BASE_URL = '/api';

// Types

// 快速回應 on a 親密記錄. Keys must match MOMENT_REACTIONS in
// routes/love-moments.js — only the key travels, never the zh-TW label.
export type MomentReactionKey = 'love' | 'fire' | 'hug' | 'memorable';

// One person's response to one record: a chip, a sentence, or both.
export interface MomentResponse {
  reaction: MomentReactionKey | null;
  note: string | null;
  nickname: string | null;
  updated_at: string;
}

// A fresh id for one record save (see createIntimateRecord). randomUUID needs a
// secure context; the fallback is only for plain-http local development.
export function newRecordClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

interface IntimateRecord {
  id: number;
  apiId?: string;
  date: string;
  time: string;
  mood: string;
  notes?: string;
  timestamp: string;
  photo?: string;      // display URL
  photoId?: string;    // photos.id, persisted so the record keeps its photo
  description?: string;
  duration?: string;
  location?: string;
  roleplayScript?: string;
  coinsEarned?: number;
  activityType?: string;
  recordedById?: string;
  recordedByNickname?: string;
  // Pre-digested by the backend so the UI doesn't have to work out who is who.
  myResponse?: MomentResponse | null;
  partnerResponse?: MomentResponse | null;
  // 感受小調查 — mine / theirs, same digest as 快速回應.
  myCheckin?: MomentCheckin | null;
  partnerCheckin?: MomentCheckin | null;
}

// 感受小調查 ("剛剛的感覺如何？"). `liked` / `timing` hold keys; labels live in
// src/components/MomentCheckinCard.tsx and lib/momentCheckins.js.
export interface MomentCheckin {
  due_at?: string | null;
  answered_at?: string | null;
  dismissed_at?: string | null;
  satisfaction?: number | null;
  liked?: string[];
  timing?: string | null;
  note?: string | null;
}

export interface MomentCheckinAnswer {
  satisfaction: number;
  liked: string[];
  timing: string | null;
  note: string | null;
}

interface ApiIntimateRecord {
  id?: string | number;
  moment_date?: string;
  notes?: string;
  created_at?: string;
  photo_url?: string;
  photo_id?: string;
  description?: string;
  duration?: string;
  location?: string;
  roleplay_script?: string;
  coins_earned?: number;
  activity_type?: string;
  recorded_by?: { id?: string; nickname?: string };
  my_response?: MomentResponse | null;
  partner_response?: MomentResponse | null;
  my_checkin?: MomentCheckin | null;
  partner_checkin?: MomentCheckin | null;
}

export interface CycleRecord {
  id: string;
  trackedBy: string;
  startDate: string;        // YYYY-MM-DD
  lengthDays: number;
  notes?: string;
  createdAt: string;
}

// 每日狀態 — keys only; labels live in src/components/DayRhythmCard.tsx.
export type DayMood = 'great' | 'good' | 'okay' | 'low' | 'stressed';
export type IntimacyIntention =
  | 'want_intimacy' | 'start_with_cuddles' | 'prefer_rest' | 'not_sure' | 'prefer_not_say';

export interface DayStatus {
  date: string;                       // YYYY-MM-DD
  mood: DayMood | null;
  intimacyIntention: IntimacyIntention | null;
  sharingEnabled: boolean;
}

interface ApiDayStatus {
  date: string;
  mood: DayMood | null;
  intimacy_intention: IntimacyIntention | null;
  sharing_enabled: boolean;
}

const toDayStatus = (row: ApiDayStatus): DayStatus => ({
  date: String(row.date).slice(0, 10),
  mood: row.mood ?? null,
  intimacyIntention: row.intimacy_intention ?? null,
  sharingEnabled: row.sharing_enabled === true,
});

export type ActivityType =
  | 'love_moment' | 'custom_script' | 'wall_post' | 'event'
  | 'achievement' | 'coins' | 'checkin';

export interface DepositTransaction {
  id: string;
  /** 'auto': the partner's automatic deposit for a positive interaction. */
  kind: 'thanks' | 'request' | 'redeem' | 'auto';
  status: 'pending' | 'confirmed' | 'declined' | 'cancelled';
  amount: number;
  note: string;
  gift_icon: string | null;
  /** For kind 'auto': the positive interaction that earned it. */
  category: string | null;
  owner_id: string;
  created_by: string;
  /** True when the row belongs to the caller's own account. */
  is_mine: boolean;
  created_at: string;
  responded_at: string | null;
}

/** Per-status totals for the 說開一件事 filter chips. */
export interface EventStatusCounts {
  all: number;
  open: number;
  closing: number;
  resolved: number;
}

export interface DepositSummary {
  paired: boolean;
  /** Net change of the average over the last 7 days (本週 +12). */
  weekDelta: number;
  me: { balance: number; available: number };
  partner: { balance: number } | null;
  /** Read-only average of both balances. */
  average: number;
  /** Partner's pending requests/redemptions that only the caller can answer. */
  awaitingMe: DepositTransaction[];
  /** Caller's own pending requests/redemptions, waiting on the partner. */
  awaitingPartner: DepositTransaction[];
  recent: DepositTransaction[];
}

export interface ActivityItem {
  id: string;
  type: ActivityType;
  actorNickname: string | null; // null for couple/system rows (coins, achievements)
  isSelf: boolean;
  description: string;
  date: string;                 // ISO timestamp
}

interface ApiCycleRecord {
  id: string;
  tracked_by: string;
  start_date: string;
  length_days: number;
  notes?: string;
  created_at: string;
  updated_at?: string;
}

interface CreateCoupleRequest {
  coupleName?: string;
  anniversaryDate?: string;
  partnerEmail?: string;
  pairingCode?: string;
}

interface CoupleResponse {
  id: string;
  coupleName?: string;
  anniversaryDate?: string;
  firstDate?: string;
  firstKissDate?: string;
  firstMeetDate?: string;
  firstKissPlace?: string;
  firstIntimacyDate?: string;
  firstIntimacyPlace?: string;
  user1Nickname: string;
  user2Nickname?: string;
  user1Gender?: string;
  user2Gender?: string;
  user1Timezone?: string;
  user2Timezone?: string;
  primaryTimezone?: string;
  createdAt: string;
  pairingCode?: string;
  user1Id?: string;
  user2Id?: string;
  isComplete?: boolean;
  waitingForPartner?: boolean;
  error_code?: string;
  pendingConflicts?: Record<string, { inviter: string; accepter: string }>;
}

interface PairingCodeResponse {
  code: string;
  expiresAt: string;
  token?: string;
}

interface SendPairingInvitationRequest {
  recipientEmail: string;
  message?: string;
}

interface PairingInvitationResponse {
  success: boolean;
  message: string;
  invitation: {
    id: string;
    recipientEmail: string;
    token?: string;
    shortCode?: string;
    createdAt: string;
    expiresAt: string;
    emailSent: boolean;
  };
}

/** One row of the inviter's own sent-invitation history (GET /my-invitations). */
export interface PairingInvitationSummary {
  id: string;
  token?: string;
  recipientEmail: string;
  status: 'pending' | 'accepted' | 'rejected' | 'expired';
  createdAt: string;
  expiresAt: string;
  type?: string;
  shortCode?: string;
}

interface AcceptPairingInvitationResponse {
  success: boolean;
  message: string;
  requiresAuth?: boolean;
  invitation?: {
    senderNickname: string;
    recipientEmail: string;
    message: string;
    token: string;
  };
  couple?: {
    id: string;
    partnerNickname: string;
    createdAt: string;
  };
  autoResolved?: boolean;
  pendingConflicts?: Record<string, { inviter: string; accepter: string }>;
}

interface ApiError {
  message?: string;
  error?: string | { message?: string; code?: string };
  error_code?: string;
  status?: number;
}

interface ApiErrorResponse {
  response?: {
    data?: ApiError;
  };
  message?: string;
}

// Intimacy Request Types
interface IntimacyRequest {
  id: string;
  senderId?: string;
  receiverId?: string;
  senderNickname: string;
  receiverNickname: string;
  messageContent: string;
  requestType: string;
  roleplayCategory?: string;
  scriptTitle?: string;
  scriptScenario?: string;
  dateLocation?: string;
  dateTheme?: string;
  scheduledTime?: string;
  status: string;
  respondedAt?: string;
  responseMessage?: string;
  alternativeType?: string;
  alternativeContent?: string;
  alternativeScheduledTime?: string;
  // 替代方案協商: shared plans the sender wants to talk about.
  altPlanIds?: string[];
  createdAt: string;
  expiresAt: string;
  direction?: 'sent' | 'received';  // Added to track if user sent or received this request
}

interface CreateIntimacyRequestRequest {
  messageContent: string;
  requestType: string;
  roleplayCategory?: string;
  scriptTitle?: string;
  scriptScenario?: string;
  dateLocation?: string;
  dateTheme?: string;
  scheduledTime?: string;
  altPlanIds?: string[];
}

interface RespondToIntimacyRequestRequest {
  accept: boolean;
  responseMessage?: string;
  alternativeType?: string;
  alternativeContent?: string;
  alternativeScheduledTime?: string;
}

// 替代方案協商 — co-authored plans (routes/intimacy-plans.js).
type AlternativePlanStatus = 'pending' | 'approved' | 'disabled';

interface AlternativePlan {
  id: string;
  requestId?: string | null;
  title: string;
  interaction?: string | null;
  timePrep?: string | null;
  // Linked roleplay script (snapshot of its id/title/簡介), or null.
  scriptId?: string | null;
  scriptTitle?: string | null;
  scriptScenario?: string | null;
  status: AlternativePlanStatus;
  revision: number;
  approvedByMe: boolean;
  approvedByPartner: boolean;
  createdByMe: boolean;
  updatedByMe: boolean;
  disabledByMe: boolean;
  disabledAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AlternativePlanInput {
  title: string;
  interaction?: string;
  timePrep?: string;
  // null clears the linked script on update.
  scriptId?: string | null;
  scriptTitle?: string | null;
  scriptScenario?: string | null;
  requestId?: string;
}

// Admin-managed 示範方案 (GET /intimacy-plans/samples, public).
interface AlternativePlanSampleData {
  id: string;
  title: string;
  interaction?: string | null;
  timePrep?: string | null;
  scriptId?: string | null;
  scriptTitle?: string | null;
}

type NegotiationResponse = 'accepted' | 'later' | 'rejected';

interface IntimacyTemplate {
  id: string;
  category: string;
  timeHint: string;
  roleplaySetup: string;
  suggestionLevel: string;
}

// AI-generated roleplay invitation messages for a chosen script.
type RoleplayMessageLevel = 'normal' | 'mild' | 'moderate' | 'explicit' | 'intense';

interface RoleplayMessageSuggestion {
  level: RoleplayMessageLevel;
  label: string;
  text: string;
}

interface GenerateRoleplayMessagesInput {
  scriptId?: string;
  scriptTitle: string;
  scriptScenario?: string;
  scriptBody?: string;
  category?: string;
  regenerate?: boolean;
  /** Where the sender picked the script — logged server-side only. */
  scriptSource?: 'owned' | 'marketplace';
}

interface RoleplayMessagesResult {
  summary: string;
  messages: RoleplayMessageSuggestion[];
  cached?: boolean;
}

// Reconciliation openers — neutral, face-saving ice-breaker lines generated
// for the "真心和解" flow at a chosen intensity (low → high).
export type ReconciliationIntensity = 'goodwill' | 'reflect' | 'talk';

export interface ReconciliationOpener {
  label: string;
  text: string;
}

// One platform-voiced「溫柔提醒」option for the 已經幾天沒有親密了 card. Authored
// by Twogether (not the partner); `recommended` marks the default tone.
export interface NudgeSuggestion {
  id?: string;
  label: string;
  emoji?: string;
  text: string;
  recommended?: boolean;
}

interface RoleplayMessageFeedbackInput {
  scriptId?: string;
  scriptTitle?: string;
  level?: string;
  messageText?: string;
  rating: 'up' | 'down';
  feedbackText?: string;
}

// 👍/👎 on an AI-generated response (情緒翻譯 / AI 諮商師). A down-vote can carry a
// context snapshot so bad cases (chiefly 你/我 perspective errors) are diagnosable.
export interface AiResponseFeedbackInput {
  surface: 'emotion_translation' | 'counselor';
  referenceId?: string;
  rating: 'up' | 'down';
  messageText?: string;
  feedbackText?: string;
  contextSnapshot?: unknown;
}

interface AlternativeIntimacyOption {
  id: string;
  category: string;
  title: string;
  description: string;
  estimatedDuration?: string;
}

interface AlternativeIntimacyOptionsGrouped {
  physical: AlternativeIntimacyOption[];
  emotional: AlternativeIntimacyOption[];
  playful: AlternativeIntimacyOption[];
  companionship: AlternativeIntimacyOption[];
}

interface IntimacyRequestPeriodStats {
  accepted: number;
  rejected: number;
  unanswered: number;
}

type IntimacyRequestNudgeReason = 'rejected' | 'unanswered' | 'rejected_and_unanswered' | null;

interface IntimacyRequestNudge {
  shouldNudge: boolean;
  reason: IntimacyRequestNudgeReason;
  message: string | null;
}

interface IntimacyRequestStats {
  week: IntimacyRequestPeriodStats;
  month: IntimacyRequestPeriodStats;
}

interface IntimacyRequestStatsResponse {
  statistics: IntimacyRequestStats;
  nudge: IntimacyRequestNudge;
}

interface Notification {
  id: string;
  notificationType: string;
  title: string;
  content: string;
  intimacyRequestId?: string;
  eventId?: string;
  coupleId?: string;
  // The exact wall post / love moment the notification is about, and (for wall
  // replies) the reply inside its thread — lets a tap land on it, not just its tab.
  targetId?: string;
  targetReplyId?: string;
  relatedUserNickname?: string;
  isRead: boolean;
  readAt?: string;
  createdAt: string;
  priority: number;
}

// Event × Icebreaker feature
export type EventVersionKey = 'neutral' | 'firm' | 'warm';
// 'closing' = 一起收尾: both partners are writing their commitments. 'resolve_pending'
// is legacy — the two-step 標記為解決 → 確認解決 handshake is gone, but production rows
// still carry it, so the UI renders those exactly like 'open'.
export type EventStatus = 'open' | 'resolve_pending' | 'closing' | 'resolved';

export interface EventVersions {
  neutral: string;
  firm: string;
  warm: string;
}

export interface IcebreakerPreview {
  title: string;
  summary: string;
  /** 完整經過 — full rewrite kept for long drafts; '' for short ones. */
  detail?: string;
  emotions: string[];
  tags: string[];
  toxicityFlags: string[];
  versions: EventVersions;
}

export interface ReplyRewritePreview {
  versions: EventVersions;
  toxicityFlags: string[];
}

// One ready-to-send "接住情緒" (receive/validate the partner's emotion) response.
export interface EmotionAcceptance {
  label: string;
  text: string;
}

// AI coaching for the receiver: a short empathy note (help them SEE the feeling)
// plus three validating responses they can send.
export interface EmotionAcceptancePreview {
  empathy: string;
  acceptances: EmotionAcceptance[];
  toxicityFlags: string[];
}

// 即時情緒檢測 — the per-message emotion meter for a reply draft (before it is
// sent): layered emotions, how the partner may mishear vs the real worry, the
// need, and a rewrite that says the need instead of the attack.
export interface DraftEmotion {
  label: string;
  emoji: string;
  intensity: number;
}

export interface DraftAnalysis {
  emotions: DraftEmotion[];
  partnerHears: { misread: string; real: string };
  need: string;
  rewrite: string;
  toxicityFlags: string[];
}

export interface AiUsageToday {
  tier: string;
  limit: number;
  used: number;
  remaining: number;
}

// --- Sophie 衝突即時介入 (Conflict Intervention) ---------------------------
// Sophie never blocks or rewrites — she only controls WHEN and HOW the partner
// receives a heated message. A held message is saved, paused, translated with
// the user's consent, then released with the original words intact.
export type ConflictMessageStatus = 'HELD' | 'IN_INTERVENTION' | 'RELEASED' | 'DELIVERED';
export type ConflictState =
  | 'PAUSED' | 'EXPLORING' | 'TRANSLATING' | 'CONFIRMING' | 'RELEASING' | 'ACTIVE_MEDIATION' | 'COMPLETED';

export interface ConflictIntervention {
  id: string;
  couple_id: string;
  event_id: string | null;
  sender_id: string;
  recipient_id: string;
  is_sender: boolean;
  original_text: string | null;
  emotion_level: 0 | 1 | 2 | 3;
  detected_signals: string[];
  message_status: ConflictMessageStatus;
  state: ConflictState;
  user_emotion: string | null;
  agency_intent: 'fight' | 'stop' | 'be_understood' | null;
  agency_goal: 'hurt' | 'understand' | null;
  underlying_need: string | null;
  emotional_translation: string | null;
  translation_confirmed: boolean;
  safety_flag: boolean;
  partner_understood: boolean | null;
  partner_understood_at: string | null;
  released_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SophiePauseCopy {
  heading: string;
  body: string[];
  reassurance: string;
  cta: string;
}

export interface SophieCoreOption {
  key: string;
  emoji: string;
  label: string;
  need: string | null;
}

export interface SophieSafetyCopy {
  heading: string;
  body: string[];
  resources: { label: string; value: string }[];
  note: string;
}

export interface SophieAgencyOption {
  key: string;
  emoji?: string;
  label: string;
  hint?: string;
}

// Sophie's highest-level intervention (the retaliation / agency moment).
export interface SophieAgencyCopy {
  intent: { heading: string; body: string[]; options: SophieAgencyOption[] };
  goal: { heading: string; body: string[]; options: SophieAgencyOption[] };
  afterUnderstand: string;
  afterHurt: { body: string; options: SophieAgencyOption[]; holdNote: string };
  afterBeUnderstood: string;
}

export interface ConflictSendResult {
  delivered?: boolean;
  held?: boolean;
  safety?: boolean;
  level: 0 | 1 | 2 | 3;
  gentle_nudge?: string | null;
  pause?: SophiePauseCopy;
  core_question?: string;
  core_options?: SophieCoreOption[];
  agency?: SophieAgencyCopy;
  safety_copy?: SophieSafetyCopy;
  intervention: ConflictIntervention;
}

export interface ConflictActiveResult {
  intervention: ConflictIntervention | null;
  pause?: SophiePauseCopy;
  core_question?: string;
  core_options?: SophieCoreOption[];
  agency?: SophieAgencyCopy;
  safety?: boolean;
  safety_copy?: SophieSafetyCopy | null;
}

export interface ConflictTranslation {
  rewrite: string | null;
  need: string | null;
  emotions: DraftEmotion[];
  partnerHears: { misread: string; real: string } | null;
}

export interface ConflictAnswerResult {
  intervention: ConflictIntervention;
  translation: ConflictTranslation;
}

// Normalize a raw intervention row from the API into the typed shape, defending
// against missing/renamed fields so the UI never renders `undefined`.
function toConflictIntervention(raw: unknown): ConflictIntervention {
  const r = (raw || {}) as Record<string, unknown>;
  const level = Number(r.emotion_level);
  return {
    id: String(r.id ?? ''),
    couple_id: String(r.couple_id ?? ''),
    event_id: typeof r.event_id === 'string' ? r.event_id : null,
    sender_id: String(r.sender_id ?? ''),
    recipient_id: String(r.recipient_id ?? ''),
    is_sender: r.is_sender === true,
    original_text: typeof r.original_text === 'string' ? r.original_text : null,
    emotion_level: ([0, 1, 2, 3].includes(level) ? level : 0) as 0 | 1 | 2 | 3,
    detected_signals: Array.isArray(r.detected_signals) ? (r.detected_signals as string[]) : [],
    message_status: (r.message_status as ConflictMessageStatus) || 'HELD',
    state: (r.state as ConflictState) || 'PAUSED',
    user_emotion: typeof r.user_emotion === 'string' ? r.user_emotion : null,
    agency_intent: (['fight', 'stop', 'be_understood'].includes(r.agency_intent as string)
      ? r.agency_intent
      : null) as ConflictIntervention['agency_intent'],
    agency_goal: (['hurt', 'understand'].includes(r.agency_goal as string)
      ? r.agency_goal
      : null) as ConflictIntervention['agency_goal'],
    underlying_need: typeof r.underlying_need === 'string' ? r.underlying_need : null,
    emotional_translation: typeof r.emotional_translation === 'string' ? r.emotional_translation : null,
    translation_confirmed: r.translation_confirmed === true,
    safety_flag: r.safety_flag === true,
    partner_understood: typeof r.partner_understood === 'boolean' ? r.partner_understood : null,
    partner_understood_at: typeof r.partner_understood_at === 'string' ? r.partner_understood_at : null,
    released_at: typeof r.released_at === 'string' ? r.released_at : null,
    created_at: String(r.created_at ?? ''),
    updated_at: String(r.updated_at ?? ''),
  };
}

// 真實故事 (Relationship Wisdom Archive)
export type StoryVoteType = 'helpful' | 'resonate' | 'repair_worked';

export interface StoryVoteCounts {
  helpful: number;
  resonate: number;
  repair_worked: number;
}

export type StoryKind = 'story' | 'article';

// --- 關係解方手冊 Relationship Playbook (public content; lib/playbooks/) ---

export type PlaybookApplyTarget = 'intimacy' | 'event';

export interface PlaybookSummary {
  id: string;
  slug: string;
  emoji: string;
  category: string;
  categoryLabel: string;
  title: string;
  subtitle: string;
  hook: string;
  tags: string[];
  estimatedReadingMinutes: number;
}

export interface PlaybookPerspective {
  role: string;
  emotions: string[];
  underlyingNeeds: string[];
}

export interface PlaybookScript {
  label: string;
  script: string;
}

export interface Playbook extends PlaybookSummary {
  version: number;
  publishedAt?: string;
  situation: { summary: string; examples: string[] };
  hiddenFeelings: { partnerA: PlaybookPerspective; partnerB: PlaybookPerspective; coreInsight: string };
  negativeCycle: { steps: string[]; consequences: string[] };
  betterConversation: {
    partnerA: PlaybookScript;
    partnerB: PlaybookScript;
    elements?: { name: string; desc: string }[];
  };
  alternativeSolutions: { id: string; title: string; emotionalNeedAddressed: string }[];
  alternativesNote?: string;
  agreement: { title: string; statements: string[] };
  reflectionQuestions: string[];
  safetyNotes: string[];
  relatedPlaybooks: string[];
  related: PlaybookSummary[];
  apply: PlaybookApplyTarget;
}

export interface PlaybookLibrary {
  playbooks: PlaybookSummary[];
  categories: { key: string; label: string }[];
}

export interface MyPlaybooks {
  saved: { slug: string; savedAt: string }[];
  reflections: { slug: string; count: number; lastAt: string }[];
}

export interface PlaybookReflection {
  id: string;
  slug: string;
  experience: string;
  answers: { question: string; answer: string }[];
  createdAt: string;
  updatedAt: string;
}

export interface StorySummary {
  id: string;
  title: string;
  // 'story' = guided 6-section personal story; 'article' = a plain-text good
  // read the user shared. Both live in the same 好文 · 故事 list.
  kind: StoryKind;
  preview: string;
  tags: string[];
  authorName: string;
  votes: StoryVoteCounts;
  commentCount: number;
  viewCount: number;
  createdAt: string;
  status?: string;
}

export interface StorySections {
  context: string;
  happened: string;
  impact: string;
  tried: string;
  repair: string;
  now: string;
}

export interface StoryInsight {
  title: string;
  body: string;
}

export interface StoryComment {
  id: string;
  body: string;
  authorName: string;
  isMine: boolean;
  createdAt: string;
}

export interface StoryDetailData {
  id: string;
  title: string;
  kind: StoryKind;
  // Guided-story sections (each value is null for kind='article').
  sections: {
    context: string | null;
    happened: string | null;
    impact: string | null;
    tried: string | null;
    repair: string | null;
    now: string | null;
  };
  // Article fields (null for kind='story').
  body: string | null;
  sourceUrl: string | null;
  sourceAuthor: string | null;
  tags: string[];
  authorName: string;
  isMine: boolean;
  status: string;
  aiInsights: { insights: StoryInsight[]; generatedAt: string } | null;
  votes: StoryVoteCounts;
  myVotes: StoryVoteType[];
  comments: StoryComment[];
  viewCount: number;
  createdAt: string;
}

export interface MyStoriesResult {
  stories: StorySummary[];
  totals: { reads: number; votes: number; comments: number };
}

// 引導模式 (Therapist Mode) — the structured payload attached to an AI
// facilitator turn so the frontend renders it as a therapist card, not a plain
// bubble. Null on ordinary human messages.
export interface TherapyCardMeta {
  id: string;
  label: string;
  emoji: string;
  color: string;
}

export interface FacilitationEvaluation {
  verdict: 'accurate' | 'partial' | 'off';
  note: string;
}

export interface MessageFacilitation {
  card: string;
  cardMeta: TherapyCardMeta | null;
  target: 'A' | 'B' | 'both';
  targetUserId: string | null;
  instruction: string;
  quickReplies: string[];
  evaluation: FacilitationEvaluation | null;
  // The evaluation grades the PREVIOUS exercise — this names which one.
  evaluatedCardMeta: TherapyCardMeta | null;
  sessionDone: boolean;
}

// Live session state + scoreboard for the 今日練習 tray and composer turn hint.
export interface FacilitationSession {
  status: 'active' | 'ended';
  activeCardMeta: TherapyCardMeta | null;
  turnOwner: string | null;
  completedCardsMeta: TherapyCardMeta[];
  skillScore: number | null;
}

export interface FacilitationAdvance {
  session: FacilitationSession | null;
  message: EventMessage | null;
}

// 真實情侶會怎麼做 (Community polls)
export interface PollOption {
  id: string;
  label: string;
  votes: number;
  percent: number;
}

export interface PollVoice {
  id: string;
  body: string;
  optionLabel: string | null;
  authorName: string;
  isMine: boolean;
  createdAt: string;
}

export interface CommunityPoll {
  id: string;
  question: string;
  scenario: string | null;
  tags: string[];
  totalVotes: number;
  myOptionId: string | null;
  options: PollOption[];
  voiceCount?: number;
  voices?: PollVoice[];
}

export interface EventMessage {
  id: string;
  eventId: string;
  senderId: string;
  content: string;
  isAi: boolean;
  // True for a message left by the couple's dedicated (human) therapist.
  isTherapist: boolean;
  aiTherapist: string | null;
  facilitation: MessageFacilitation | null;
  createdAt: string;
  readAt: string | null;
  editedAt: string | null;
  // Sophie 衝突即時介入: present when this reply was released through the mediator
  // — the underlying-need translation shown inline beneath the original words,
  // plus the display name of the sender's AI 諮商師 that helped compose it.
  sophieTranslation: string | null;
  sophieNeed: string | null;
  sophieCompanion: string | null;
}

// 婚姻檢查 (Marriage Check-up)
export interface MarriageCheckupAnswers {
  scores: Record<string, number>;
  notes: Record<string, string>;
  gratitude: string;
  attention: string;
}

export interface MarriageCheckup {
  id: string;
  status: 'collecting' | 'revealed';
  createdBy: string;
  createdAt: string;
  revealedAt: string | null;
  mySubmitted: boolean;
  partnerSubmitted: boolean;
  myAnswers: MarriageCheckupAnswers | null;
  partnerAnswers: MarriageCheckupAnswers | null;
  aiSummary: string;
  aiPoints: string[];
}

export interface MarriageCheckupHistoryItem {
  id: string;
  status: string;
  createdAt: string;
  revealedAt: string | null;
  aiSummary: string;
}

export interface EventRecord {
  id: string;
  coupleId: string;
  createdBy: string;
  title: string;
  summary: string;
  /** 完整經過 — full rewrite kept for long drafts; null for short ones. */
  detail: string | null;
  emotions: string[];
  tags: string[];
  toxicityFlags: string[];
  versions: EventVersions;
  selectedVersion: EventVersionKey | null;
  status: EventStatus;
  isPrivate: boolean;
  publicStatus: 'private' | 'published';
  publicTitle: string | null;
  resolveRequestedBy: string | null;
  resolveRequestedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  contentEditedAt: string | null;
  unreadCount: number;
  lastMessagePreview: string | null;
  translationEnabled: boolean;
  therapyNote: TherapyNote | null;
  // Only the list endpoint computes this, so it is undefined elsewhere rather
  // than a misleading `false`. True means the 收尾 is waiting on ME.
  closurePendingMe?: boolean;
  messages: EventMessage[];
}

// 一起收尾 (event closure). Batch 1 of the Event Resolution Framework v2.
// Shape mirrors serializeClosure() in routes/event-closure.js — a partner's
// commitment is server-side null until I've submitted mine, so consumers can
// tell "not shared yet" (null) apart from "shared, empty" without any client
// gating.
export type ClosurePhase = 'collecting' | 'finalized' | 'abandoned';
export type ClosureParticipantStatus = 'pending' | 'submitted' | 'skipped' | 'auto_skipped';
export type ClosureReviewStatus = 'pending_review' | 'agreed' | 'change_requested';
// The shared decision has its own lifecycle: it starts 'none' (nobody proposed
// one) and becomes 'proposed' the moment someone writes it — NOT 'pending_review',
// which is the *commitment* review vocabulary. Conflating the two is what made
// the decision permanently unreviewable.
export type SharedDecisionStatus = 'none' | 'proposed' | 'change_requested' | 'agreed';
// Mirrors commitments_status_valid in migration 083.
export type CommitmentStatus = 'draft' | 'active' | 'completed' | 'skipped' | 'replaced';
export type ClosureAssistField = 'commitment' | 'decision';

export interface ClosureCommitment {
  id: string;
  ownerId: string;
  text: string;
  status: CommitmentStatus;
  reviewStatus: ClosureReviewStatus;
  reviewNote: string | null;
  reviewedAt: string | null;
  dueAt: string | null;
}

export interface ClosureParticipant {
  userId: string;
  status: ClosureParticipantStatus;
  submittedAt: string | null;
  reviewedAt?: string | null;
  commitment: ClosureCommitment | null;
  nickname?: string;
}

export interface EventClosure {
  eventId: string;
  status: ClosurePhase;
  eventStatus: EventStatus;
  startedBy: string;
  startedAt: string;
  deadlineAt: string;
  finalizedAt: string | null;
  therapyNote: TherapyNote | null;
  insight: string | null;
  insightAt: string | null;
  me: ClosureParticipant;
  partner: ClosureParticipant;
  sharedDecision: string | null;
  sharedDecisionBy: string | null;
  sharedDecisionStatus: SharedDecisionStatus;
  sharedDecisionNote: string | null;
  canCancel: boolean;
}

// 情緒翻譯 (emotion / need translation) for a single message.
export interface MessageTranslation {
  emotions: { label: string; intensity: number }[];
  need: string;
  rewrite: string;
}

// Keyed by message id.
export type MessageTranslationMap = Record<string, MessageTranslation>;

// A translation fetch reports how many messages it asked the model for versus
// how many came back usable, so an empty or partial batch can be explained to
// the user instead of rendering as silence. `requested` counts only the
// still-uncached messages, so a fully cached thread reports 0/0.
export interface MessageTranslationResult {
  translations: MessageTranslationMap;
  requested: number;
  translated: number;
  partial: boolean;
  error_code?: string;
  message?: string;
}

// Normalize a /translations response. A body without the counts (nothing was
// generated this request, so there is nothing to report) is treated as complete
// rather than as a silent failure.
function toTranslationResult(body: unknown): MessageTranslationResult {
  const data = (body || {}) as Partial<MessageTranslationResult>;
  const translations = (data.translations || {}) as MessageTranslationMap;
  const requested = typeof data.requested === 'number' ? data.requested : 0;
  const translated = typeof data.translated === 'number' ? data.translated : requested;
  return {
    translations,
    requested,
    translated,
    partial: data.partial === true,
    error_code: data.error_code,
    message: data.message,
  };
}

// 治療摘要 (Therapy Note) — the structured post-conflict summary for a resolved
// event. Shared to both partners, generated once.
export interface TherapyNote {
  trigger: string;
  needs: { who: string; need: string }[];
  cycle: string[];
  repairs: { who: string; text: string }[];
  nextTime: string;
}

// The between-sessions 諮商摘要: a digest of a window of events the couple can
// bring into their next counseling session.
export interface TherapySummary {
  overview: string;
  themes: string[];
  emotions: string[];
  repaired: { title: string; insight: string }[];
  unresolved: { title: string; note: string }[];
  questions: string[];
}

export type TherapySummaryResult =
  | {
      ok: true;
      summary: TherapySummary;
      period: { days: number; label: string; eventCount: number };
      cached: boolean;
    }
  // Expected non-error states (not paired yet / no events in window) — the UI
  // shows a guiding empty state, not a red error toast.
  | { ok: false; errorCode: 'NOT_PAIRED' | 'NO_EVENTS'; message: string };

// 溝通模式 (communication pattern): the cross-conflict "third party" view of the
// ONE recurring loop the couple keeps falling into, plus gentle signals and one
// small exit practice. See src/content/communicationPrinciples.ts (模式 principle).
export interface CommunicationPattern {
  recurringCycle: string[];
  signals: string[];
  exitTip: string;
}

export type CommunicationPatternResult =
  | { ok: true; pattern: CommunicationPattern; eventCount: number; cached: boolean }
  // Expected non-error states (not paired / not enough resolved events yet) — the
  // UI shows a guiding empty state, not a red error toast.
  | {
      ok: false;
      errorCode: 'NOT_PAIRED' | 'NOT_ENOUGH_EVENTS';
      message: string;
      progress?: { have: number; need: number };
    };

// A previously generated 諮商摘要 snapshot the couple can re-open for free — the
// full summary travels with each entry so viewing an old one costs no AI credit.
export interface TherapySummaryHistoryEntry {
  id: string;
  periodDays: number;
  periodLabel: string;
  eventCount: number | null;
  createdAt: string;
  summary: TherapySummary;
}

// 話題建議 (Therapy Topics): AI-suggested discussion topics for the couple's
// NEXT session, proactively drawn from recent events. Unlike TherapySummary
// (which organizes what already happened), this looks forward and is
// designed to never come back empty — a quiet couple still gets grounded
// topics, just with a reassuring "no conflict ≠ no relationship problem" tone.
export interface TherapyTopic {
  title: string;
  whySuggested: string;
  prompts: string[];
}
export interface TherapyTopics {
  intro: string;
  topics: TherapyTopic[];
}
export type TherapyTopicSelectionStatus = 'selected' | 'saved' | 'dismissed';
export interface TherapyTopicSelection {
  status: TherapyTopicSelectionStatus | null;
  notes: string | null;
  updatedAt: string;
}
export interface TherapyTopicsPeriod {
  days: number;
  appliedDays: number;
  label: string;
  eventCount: number;
  quiet: boolean;
}

export type TherapyTopicsResult =
  | {
      ok: true;
      inputHash: string;
      topics: TherapyTopics;
      period: TherapyTopicsPeriod;
      selections: Record<number, TherapyTopicSelection>;
      cached: boolean;
    }
  // The only expected non-error state — this endpoint deliberately never
  // guards on "no events": a quiet couple still gets general topics.
  | { ok: false; errorCode: 'NOT_PAIRED'; message: string };

export interface TherapyTopicsHistoryEntry {
  id: string;
  inputHash: string;
  periodDays: number;
  appliedDays: number;
  periodLabel: string;
  quiet: boolean;
  eventCount: number | null;
  createdAt: string;
  topics: TherapyTopics;
  selections: Record<number, TherapyTopicSelection>;
}

// The static 話題庫 — curated relationship-maintenance topics, always
// available with no AI generation, no quota cost.
export interface TherapyTopicLibraryEntry {
  id: string;
  title: string;
  description: string;
  prompts: string[];
}
export interface TherapyTopicLibraryResult {
  library: TherapyTopicLibraryEntry[];
  selections: Record<string, TherapyTopicSelection>;
}

// The dedicated therapist's read-only view of a client couple's latest topics
// (both AI-generated and library), including the couple's own picks/notes.
export interface TherapistClientTopics {
  topics: TherapyTopics | null;
  period: TherapyTopicsPeriod | null;
  selections: Record<number, TherapyTopicSelection>;
  generatedAt: string | null;
  library: TherapyTopicLibraryEntry[];
  librarySelections: Record<string, TherapyTopicSelection>;
}

// 專屬諮商空間 (Dedicated counseling space) — the shared thread + session page
// between a couple and their dedicated therapist. The couple reaches it via
// /therapists/dedicated/space, the therapist via /therapists/clients/:id/space;
// both see the exact same data.
export interface DedicatedMessage {
  id: string;
  senderId: string | null;
  senderName: string | null;
  isTherapist: boolean;
  isMine: boolean;
  content: string;
  createdAt: string;
}
export type DedicatedAgendaSource = 'manual' | 'message' | 'topic';
export interface DedicatedAgendaItem {
  id: string;
  content: string;
  source: DedicatedAgendaSource;
  sourceMessageId: string | null;
  sourceRef: string | null;
  status: 'open' | 'discussed';
  sessionId: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
}
export interface DedicatedSession {
  id: string;
  notes: string;
  startedAt: string;
  updatedAt: string;
  updatedByName: string | null;
  endedAt: string | null;
}
export interface DedicatedPastSession extends DedicatedSession {
  discussed: string[];
}
export interface DedicatedSpaceTopic {
  ref: string;
  kind: 'ai' | 'library';
  title: string;
  why: string;
  status: TherapyTopicSelectionStatus | null;
  notes: string | null;
}
export interface SupportingConversation {
  eventId: string;
  eventTitle: string;
  context: string;
  addedAt: string | null;
}

export interface ParticipantAttribution {
  who: string;
  userId?: string;
  note?: string;
}

export type CounselingIssueStatus = 'suggested' | 'confirmed' | 'dismissed';

export interface CounselingIssue {
  id: string;
  coupleId: string;
  sourceEventId: string | null;
  sourceEventTitle: string;
  sourceEventCreatedAt: string | null;
  title: string;
  description: string;
  context: string;
  underlyingNeeds: string[];
  participantAttributions: ParticipantAttribution[];
  status: CounselingIssueStatus;
  duplicateOfIssueId: string | null;
  duplicateOf: {
    id: string;
    title: string;
    description: string;
    sourceEventId: string | null;
    sourceEventTitle: string;
    isExactDuplicate?: boolean;
  } | null;
  supportingEventIds: string[];
  supportingConversations: SupportingConversation[];
  confirmedBy: string | null;
  addedToSummaryAt: string | null;
  dismissedBy: string | null;
  dismissedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RecurringPatternConfidence = 'emerging' | 'recurring' | 'strong';
export type RecurringPatternStatus = 'suggested' | 'confirmed' | 'dismissed';
export type RecurringPatternType = 'recurring_need' | 'conflict_pattern' | 'relationship_theme' | 'emerging_pattern';

export interface RecurringPattern {
  id: string;
  coupleId: string;
  title: string;
  description: string;
  patternType: RecurringPatternType;
  category: string;
  linkedIssueIds: string[];
  linkedEventIds: string[];
  linkedIssues: Array<{
    id: string;
    title: string;
    sourceEventId: string | null;
    sourceEventTitle: string;
    status: CounselingIssueStatus;
  }>;
  linkedConversations: Array<{
    eventId: string;
    title: string;
    createdAt: string | null;
  }>;
  frequency: number;
  confidence: RecurringPatternConfidence;
  status: RecurringPatternStatus;
  expressedBy: ParticipantAttribution[];
  firstObservedAt: string;
  lastObservedAt: string;
  confirmedBy: string | null;
  addedToSummaryAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CounselingSummaryItems {
  confirmedIssues: CounselingIssue[];
  pendingSuggestions: CounselingIssue[];
  patterns: RecurringPattern[];
  thresholds: { emergingMin: number; recurringMin: number };
}

export interface DedicatedSpace {
  role: 'couple' | 'therapist';
  therapist: { displayName: string; title: string | null; photoUrl: string | null };
  messages: DedicatedMessage[];
  agenda: DedicatedAgendaItem[];
  session: DedicatedSession | null;
  pastSessions: DedicatedPastSession[];
  sessionCount: number;
  topics: DedicatedSpaceTopic[];
  summaries: TherapySummaryHistoryEntry[];
  counselingIssues?: CounselingIssue[];
  recurringPatterns?: RecurringPattern[];
}

export interface CreateEventInput {
  title: string;
  summary: string;
  /** 完整經過 — passed straight through from the icebreaker preview. */
  detail?: string | null;
  emotions: string[];
  tags: string[];
  toxicityFlags: string[];
  versions: EventVersions;
  selectedVersion: EventVersionKey | null;
  /** The (possibly user-edited) opener actually sent; ai versions stay pristine. */
  openingMessage?: string | null;
  isPrivate: boolean;
}

export interface EventListFilters {
  status?: EventStatus | 'all';
  tag?: string;
  limit?: number;
  offset?: number;
}

export interface EventAnalyticsData {
  counts: { last7: number; last30: number };
  resolutionRate: number;
  avgResolutionHours: number | null;
  tagDistribution: { tag: string; count: number }[];
  emotionDistribution: { emotion: string; count: number }[];
  dailyTrend: { date: string; count: number }[];
  hotspotHours: { hour: number; count: number }[];
}

export type WallPostCategory = 'important' | 'general';

// One-tap acknowledgements on a wall post. Keys must match WALL_REACTIONS in
// routes/wall.js; the emoji/label pairing lives in src/components/WallView.tsx.
export type WallReactionKey = 'hug' | 'understand' | 'thanks' | 'later';

export interface WallPost {
  id: string;
  content: string;
  mood_tag: string | null;
  category: WallPostCategory;
  author_id: string;
  author_nickname: string | null;
  reply_count: number;
  // Ordered public URLs of attached photos/videos (empty for text-only posts).
  // Use isVideoUrl() (src/utils/script.ts) to render <img> vs <video>.
  media: string[];
  // When true, only the author can see this post; the partner never sees it and
  // isn't notified. Distinct from public_status (匿名公開 to the public Q&A).
  is_private: boolean;
  // When the partner last saw this post (null = not yet). Only rendered on the
  // author's own shared posts — a private post never reaches the partner.
  partner_read_at?: string | null;
  // The non-author's 心意回應 on this post, and the viewer's own. Pre-digested
  // server-side so the UI doesn't have to work out who is who.
  partner_reaction?: { reaction: WallReactionKey; created_at: string } | null;
  my_reaction?: WallReactionKey | null;
  public_status?: 'private' | 'published';
  public_title?: string | null;
  created_at: string;
  updated_at: string;
}

export interface WallReply {
  id: string;
  post_id: string;
  content: string;
  author_id: string;
  author_nickname: string | null;
  is_ai?: boolean;
  // True for a reply left by the couple's dedicated (human) therapist.
  is_therapist?: boolean;
  ai_therapist?: string | null;
  created_at: string;
}

export interface JourneyMilestoneExtras {
  photo?: string;
  likedThen?: string;
  realizeNow?: string;
}

export interface JourneyStoryMilestone extends JourneyMilestoneExtras {
  id: string;
  kind?: string;
  baseRef?: string;
  emoji: string;
  title: string;
  date: string;
  place?: string;
  description: string;
}

export interface JourneyMilestoneInput {
  emoji: string;
  title: string;
  date: string;
  place?: string | null;
  description?: string | null;
  photo?: string | null;
  likedThen?: string | null;
  realizeNow?: string | null;
}

export interface JourneyData {
  added: JourneyStoryMilestone[];
  enrich: Record<string, JourneyMilestoneExtras>;
}

export interface CreateWallPostInput {
  content: string;
  mood_tag?: string | null;
  category?: WallPostCategory;
  // New photo/video files to attach (up to 4). Sent as multipart when present.
  media?: File[];
  // When true, only the author can see the post.
  is_private?: boolean;
}

export interface UpdateWallPostInput {
  content?: string;
  mood_tag?: string | null;
  category?: WallPostCategory;
  // New photo/video files to attach.
  media?: File[];
  // URLs of existing media to keep, in order. Presence of this field (even
  // empty) tells the server to rebuild the media set; absence leaves it as-is.
  existingMedia?: string[];
  // Toggle post privacy (used by the composer and the card's quick toggle).
  is_private?: boolean;
}

// Lets a caller watch bytes-sent progress on a multipart upload and cancel it
// mid-flight (e.g. the wall composer's upload progress ring + 取消上傳 button).
// Both are no-ops for the plain-JSON path (no files to track or worth aborting).
export interface UploadProgressOptions {
  onUploadProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

// Marketplace — public custom-script discovery + community rating
export type ScriptCategory = 'romantic' | 'adventurous' | 'school' | 'bold';
export type ScriptReportReason = 'inappropriate' | 'spam' | 'copyright' | 'other';

export interface MarketplaceScript {
  id: string;
  title: string;
  category: ScriptCategory;
  scenario: string;
  location?: string | null;
  /** 番號 of the video the script is based on. */
  productCode?: string | null;
  /** http(s) trailer link, opened in a new tab. */
  trailerUrl?: string | null;
  script: string;
  tags: string[];
  duration: string;
  thumbnailUrl?: string | null;
  authorId: string;
  authorName: string;
  avgStars: number;
  ratingCount: number;
  isPublic: boolean;
  isCustom: true;
  createdAt: string;
  updatedAt?: string;
}

export interface MarketplaceScriptDetail extends MarketplaceScript {
  myRating: { stars: number; reviewText: string | null } | null;
  isFavorited: boolean;
  isAuthor: boolean;
}

export interface ScriptRatingEntry {
  id: string;
  stars: number;
  reviewText: string | null;
  userId: string;
  authorName: string;
  createdAt: string;
  updatedAt: string;
}

// Auth storage keys — keep in sync with reads in App.tsx.
const AUTH_STORAGE_KEYS = ['authToken', 'authUser', 'authState', 'authTokenExpiresAt'] as const;

export const clearAuthStorage = (): void => {
  AUTH_STORAGE_KEYS.forEach((key) => localStorage.removeItem(key));
  // Signed out → drop every cached page so the next account starts clean.
  clearQueryCache();
  clearResponseCache();
};

export type SessionExpiredReason = 'expired' | 'invalid' | 'manual' | 'password_changed';

// Module-level guard so we only dispatch the expiration event once per
// "logged-in session". A burst of parallel requests (each returning 401) would
// otherwise trigger the redirect handler N times.
let sessionExpiredDispatched = false;

export const dispatchSessionExpired = (reason: SessionExpiredReason): void => {
  if (sessionExpiredDispatched) return;
  sessionExpiredDispatched = true;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('auth:session-expired', { detail: { reason } }));
  }
};

// Called by the auth flow after a successful login/register so the next
// expiration can be detected.
export const resetSessionExpiredGuard = (): void => {
  sessionExpiredDispatched = false;
};

// Freemium: error_codes the backend returns (429) when a free couple hits a
// usage cap. The response interceptor turns any of these into a global
// `billing:limit-reached` event so the app can surface the upgrade paywall
// uniformly, no matter which feature triggered it.
export const BILLING_LIMIT_CODES = new Set([
  'AI_DAILY_LIMIT_REACHED',
  'SCRIPT_LIMIT_REACHED',
  'PHOTO_LIMIT_REACHED',
]);

export interface BillingPlan {
  id: 'pass_30' | 'pass_90' | 'pass_365';
  days: number;
  amount: number;
  label: string;
}

export interface BillingStatus {
  tier: 'free' | 'premium';
  expiresAt: string | null;
  hasCouple: boolean;
  plans: BillingPlan[];
}

// Which Taiwanese payment gateway to route a checkout through.
export type PaymentProvider = 'ecpay' | 'newebpay';

// Optional buyer details printed on the electronic receipt (報帳用). Both are
// free-form opt-ins — most buyers leave them blank.
export interface ReceiptDetails {
  title?: string;   // 收據抬頭
  taxId?: string;   // 統一編號 (8 digits)
}

// A paid transaction in "我的購買紀錄" — Premium passes and paid therapist
// sessions share this shape.
export interface PaymentOrderRecord {
  orderNo: string;
  source: 'premium' | 'session';
  itemLabel: string;
  amount: number;
  status: 'pending' | 'paid' | 'failed' | string;
  provider: PaymentProvider | null;
  paymentMethod: string | null;
  createdAt: string;
  paidAt: string | null;
  receiptNo: string | null;
  receiptIssuedAt: string | null;
  invoiceNo: string | null;
}

// The issued electronic receipt document itself (lib/receipts.js).
export interface PaymentReceipt {
  receiptNo: string;
  itemLabel: string;
  amount: number;
  currency: string;
  provider: PaymentProvider | null;
  tradeNo: string | null;
  invoiceNo: string | null;
  buyerEmail: string | null;
  buyerName: string | null;
  buyerTitle: string | null;
  buyerTaxId: string | null;
  issuedAt: string;
  sellerName: string;
  sellerTaxId: string | null;
  sellerContact: string;
}

// Builds a hidden form and POSTs it to the gateway's hosted checkout — a
// full-page navigation, exactly how both ECPay and NewebPay expect the redirect.
export const submitGatewayForm = (actionUrl: string, params: Record<string, string>): void => {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = actionUrl;
  form.style.display = 'none';
  Object.entries(params).forEach(([name, value]) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = String(value);
    form.appendChild(input);
  });
  document.body.appendChild(form);
  form.submit();
};

// Returns the unix-ms timestamp at which the current token expires, or null
// if no token is stored or the expiry can't be determined. Prefers the
// authoritative `authTokenExpiresAt` value set at login; falls back to
// decoding the JWT payload for already-logged-in clients that pre-date this
// change.
export const getTokenExpiry = (): number | null => {
  const stored = localStorage.getItem('authTokenExpiresAt');
  if (stored) {
    const ms = Date.parse(stored);
    if (!Number.isNaN(ms)) return ms;
  }
  const token = localStorage.getItem('authToken');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    // base64url → base64
    const payload = JSON.parse(
      atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))
    ) as { exp?: number };
    if (typeof payload.exp === 'number') return payload.exp * 1000;
  } catch {
    return null;
  }
  return null;
};

// Enhanced API Client with error handling
export interface PushDevice {
  id: string;
  endpoint: string;
  platform: 'ios' | 'android' | 'desktop' | 'other';
  createdAt: string;
  lastSuccessAt: string | null;
}

export interface PushStatus {
  configured: boolean;
  publicKey: string | null;
  devices: PushDevice[];
}

const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
  },
});
// Repeat GETs of page data answer from memory for a few seconds and share
// in-flight requests (src/services/responseCache.ts).
// 訪客模式: while a visitor has no account, guestAdapter answers every request
// from the session-only mock backend (src/guest/) instead of the network.
apiClient.defaults.adapter = guestAdapter(cachingAdapter(axios.getAdapter(apiClient.defaults.adapter)));

// An LLM generation regularly runs past the 15s client default. The 諮商師
// comment is the worst case: it can chain three sequential Claude calls
// (generate → reflection judge → regenerate on a failed verdict), so 20–45s in
// prod is normal. When axios gives up first, the request is aborted as a
// TIMEOUT even though the server goes on to answer 200, so the user sees a
// false "連線逾時 / 暫時無法回應" (this was the bug behind 請 AI 諮商師加入 failing
// in a private conversation). Every LLM-backed call sets this instead of the
// default; a higher ceiling has no cost — the promise resolves the moment the
// server answers, it just stops us abandoning a request that's still working.
const AI_TIMEOUT = 60000;

// Script text caps on the invitation endpoints (routes/intimacy-requests.js).
// Scripts themselves may be much longer (custom/marketplace allow 1500-char
// scenarios and 150k-char bodies), so clip instead of failing validation.
const SCRIPT_SCENARIO_SEND_MAX = 500;
const SCRIPT_BODY_SEND_MAX = 8000;
const clipText = (s: string | undefined, max: number): string | undefined =>
  s && s.length > max ? s.slice(0, max) : s;

// The default 15s timeout is fine for JSON requests but far too short for a
// multipart upload: a wall post can carry up to 4 files (images ≤10MB, videos
// ≤30MB each), and on a mobile connection those bytes take much longer than
// 15s to leave the device. When axios gives up first, the upload usually still
// completes server-side — the user gets a false "network failed" while the post
// actually posts. Scale the timeout with the payload (min 60s), with a generous
// ceiling for the worst case (~4 videos).
const uploadTimeoutFor = (files: readonly File[]): number => {
  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
  // Budget ~1s per 40KB (~320kbps effective) on top of a 60s floor.
  const scaled = 60000 + Math.ceil(totalBytes / (40 * 1024)) * 1000;
  return Math.min(scaled, 300000); // cap at 5 min
};

// Reject anything that isn't shaped like a JWT before it can poison
// localStorage and trigger the malformed-token 403/401 loop on every
// subsequent request. Also persists the server-supplied expiry so the
// proactive-logout timer in App.tsx doesn't need to decode the JWT.
function persistAuth(token: unknown, user: unknown, tokenExpiresAt?: unknown): void {
  if (typeof token !== 'string' || token.split('.').length !== 3) {
    throw new Error(tr('登錄失敗：伺服器回傳的憑證格式異常', 'Sign-in failed: the server returned credentials in an unexpected format'));
  }
  localStorage.setItem('authToken', token);
  localStorage.setItem('authUser', JSON.stringify(user));
  if (typeof tokenExpiresAt === 'string' && tokenExpiresAt.length > 0) {
    localStorage.setItem('authTokenExpiresAt', tokenExpiresAt);
  }
  resetSessionExpiredGuard();
}

// Request interceptor to add auth token
apiClient.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('authToken');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    // Interface language → the server translates user-facing `message` fields
    // (middleware/locale.js) and lets AI replies follow the same language.
    config.headers['X-Locale'] = getLocale();
    // Dev only: logging every payload in production retained whole responses
    // (photos lists, threads) in memory and cost main-thread time per call.
    if (import.meta.env.DEV) console.log(`API Request: ${config.method?.toUpperCase()} ${config.url}`, config.data);
    return startApiTimer(config);
  },
  (error) => {
    console.error('Request interceptor error:', error);
    return Promise.reject(error);
  },
  // Synchronous: runs inside the apiClient.get() call, so perf's
  // runInBackground() mark is still set when startApiTimer reads it.
  { synchronous: true }
);

// Response interceptor for unified error handling
apiClient.interceptors.response.use(
  (response) => {
    setLastRequestId(response.headers?.['x-request-id']);
    recordApiTiming(response.config, response.status, response.headers?.['server-timing']);
    // A successful write can change more than its own resource (an AI call
    // spends quota, a wall post moves the activity feed and summary), so it
    // marks every cached page stale — still painted instantly, but refreshed
    // on the next visit — and drops the short-lived GET responses.
    if ((response.config.method || 'get').toLowerCase() !== 'get') {
      invalidateQueries('');
      clearResponseCache();
    }
    if (import.meta.env.DEV) console.log(`API Response: ${response.status} ${response.config.url}`, response.data);
    return response;
  },
  (error) => {
    setLastRequestId(error.response?.headers?.['x-request-id']);
    console.error('API Error:', error);

    // A GET that got no response (timeout / dropped connection) is safe to
    // repeat, and the usual cause is a cold or momentarily busy server
    // instance that is warm by the time we ask again. Retry it once, quietly,
    // before telling the user anything. Writes are never retried here — a
    // repeated POST could duplicate the action.
    const config = error.config;
    const canceled = axios.isCancel(error) || error.code === 'ERR_CANCELED';
    if (error.response) {
      recordApiTiming(config, error.response.status, error.response.headers?.['server-timing']);
    } else if (canceled) {
      recordApiTiming(config, 'CANCELED');
    } else if (config) {
      const isTimeoutErr = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message || '');
      recordApiTiming(config, isTimeoutErr ? 'TIMEOUT' : 'NETWORK_ERROR');
      // Only plain reads: a GET with a raised timeout (AI_TIMEOUT etc.) is an
      // expensive generation, and repeating it would spend a second LLM call.
      const plainRead = (config.method || 'get').toLowerCase() === 'get' && (config.timeout ?? 0) <= 15000;
      if (plainRead && !config._retried) {
        config._retried = true;
        return apiClient(config);
      }
    }

    // The user hit "取消上傳" (AbortController.abort()) — not a failure, just
    // an intentional stop. Give it its own error_code so callers can treat it
    // as silent/expected instead of surfacing a red "上傳失敗" toast.
    if (axios.isCancel(error) || error.code === 'ERR_CANCELED') {
      const canceledError = new Error(tr('已取消上傳', 'Upload cancelled')) as Error & { error_code?: string };
      canceledError.error_code = 'CANCELED';
      throw canceledError;
    }

    if (error.response) {
      // Server responded with error status
      const { status, data } = error.response;
      // Extract error message from nested structure
      const errorMessage = data?.error?.message || data?.message || data?.error || tr('未知錯誤', 'Unknown error');
      const errorCode = data?.error_code || data?.error?.code || data?.error?.error_code;
      const requestUrl = error.config?.url || '';
      
      // Treat these error codes as "the session is no longer valid, send the
      // user back to login" regardless of whether the status is 401 or 403.
      // The backend (middleware/auth.js) uses 401 for "no/invalid token" and
      // 403 for "jwt.verify failed (expired/malformed)".
      const sessionExpiredCodes = new Set(['TOKEN_EXPIRED', 'TOKEN_INVALID', 'TOKEN_MISSING', 'TOKEN_REVOKED']);
      const isAuthEndpoint = requestUrl.includes('/auth/login') || requestUrl.includes('/auth/register');

      // Handle specific error cases
      if (status === 401) {
        // Check if this is a login/register request - don't clear tokens for these
        if (isAuthEndpoint) {
          const authError = new Error(tr('登錄信息錯誤，請檢查郵箱和密碼', 'Sign-in details are incorrect. Please check your email and password')) as Error & { error_code?: string; status?: number; data?: unknown };
          authError.error_code = errorCode;
          authError.status = status;
          authError.data = data;
          throw authError;
        } else {
          // Token expired or invalid for authenticated requests. TOKEN_REVOKED =
          // the password was changed (reset on another device), which signs
          // out every older session — say so instead of "expired".
          clearAuthStorage();
          const revoked = errorCode === 'TOKEN_REVOKED';
          dispatchSessionExpired(revoked ? 'password_changed' : 'expired');
          const authError = new Error(revoked
            ? tr('你的密碼已經變更，請用新密碼重新登入', 'Your password was changed. Please sign in with your new password')
            : tr('登錄已過期，請重新登錄', 'Your session has expired. Please sign in again')) as Error & { error_code?: string; status?: number; data?: unknown };
          authError.error_code = errorCode;
          authError.status = status;
          authError.data = data;
          throw authError;
        }
      } else if (status === 403) {
        // A 403 with a session-related error_code (or the legacy "Invalid
        // or expired token" message from older deployments) means the JWT
        // was rejected by the auth middleware — treat it like a 401, clear
        // storage, and send the user back to login. A 403 without one of
        // these signals is a legitimate authorization failure (e.g. trying
        // to access someone else's resource) and stays "沒有權限".
        const dataObj = (data ?? {}) as { message?: string };
        const tokenIssue =
          sessionExpiredCodes.has(errorCode) ||
          errorCode === 'INVALID_TOKEN' ||
          dataObj.message === 'Invalid or expired token';
        if (!isAuthEndpoint && tokenIssue) {
          clearAuthStorage();
          dispatchSessionExpired(errorCode === 'TOKEN_EXPIRED' ? 'expired' : 'invalid');
          const authError = new Error(tr('登錄已過期，請重新登錄', 'Your session has expired. Please sign in again')) as Error & { error_code?: string; status?: number; data?: unknown };
          authError.error_code = errorCode;
          authError.status = status;
          authError.data = data;
          throw authError;
        }
        const forbiddenError = new Error(tr('沒有權限執行此操作', 'You don\'t have permission to do this')) as Error & { error_code?: string; status?: number; data?: unknown };
        forbiddenError.error_code = errorCode;
        forbiddenError.status = status;
        forbiddenError.data = data;
        throw forbiddenError;
      } else if (status === 404) {
        // Prefer the backend's specific message (e.g. "這個邀請已被撤回…")
        // so the user knows what to do, falling back to a generic string
        // only when the body has none.
        const backendMessage = data?.message || data?.error?.message;
        const notFoundError = new Error(backendMessage || tr('請求的資源不存在', 'The requested resource doesn\'t exist')) as Error & { error_code?: string; status?: number; data?: unknown };
        notFoundError.error_code = errorCode;
        notFoundError.status = status;
        notFoundError.data = data;
        throw notFoundError;
      } else if (status === 422) {
        // For validation errors, show the detailed error message
        const validationError = new Error(errorMessage) as Error & { error_code?: string; status?: number; data?: unknown };
        validationError.error_code = errorCode;
        validationError.status = status;
        validationError.data = data;
        throw validationError;
      } else if (status === 429) {
        // Usage-cap hit. If it's one of our freemium caps, broadcast a global
        // event so the app can show the upgrade paywall; still throw so the
        // calling code can stop its own flow. Non-billing 429s (if any) just throw.
        // A caller can opt out of the redirect (skipBillingRedirect) when the
        // capped AI call is optional and losing the current screen would cost
        // the user in-progress work — they handle the 429 locally instead.
        const skipRedirect = error.config?.skipBillingRedirect === true;
        if (BILLING_LIMIT_CODES.has(errorCode) && !skipRedirect && typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('billing:limit-reached', {
              detail: { error_code: errorCode, message: errorMessage },
            })
          );
        }
        const limitError = new Error(errorMessage) as Error & { error_code?: string; status?: number; data?: unknown };
        limitError.error_code = errorCode;
        limitError.status = status;
        limitError.data = data;
        throw limitError;
      } else if (status >= 500) {
        // Same as 404: surface the backend's specific message when it has
        // one (e.g. "回應親密請求失敗") so the user sees what feature failed
        // instead of a featureless "服務器內部錯誤".
        const backendMessage = data?.message || data?.error?.message;
        const serverError = new Error(backendMessage || tr('服務器內部錯誤，請稍後再試', 'Something went wrong on our server. Please try again in a moment')) as Error & { error_code?: string; status?: number; data?: unknown };
        serverError.error_code = errorCode;
        serverError.status = status;
        serverError.data = data;
        throw serverError;
      }
      
      const apiError = new Error(errorMessage) as Error & { error_code?: string; status?: number; data?: unknown };
      apiError.error_code = errorCode;
      apiError.status = status;
      apiError.data = data;
      throw apiError;
    } else if (error.request) {
      // No response came back. Two very different situations land here, and
      // conflating them is what made photo uploads look like they'd failed
      // when they hadn't: a real network failure vs. the client giving up on
      // a request that the server is still (successfully) processing.
      //
      // Axios aborts a request that outruns its `timeout` with
      // code 'ECONNABORTED' (older) / 'ETIMEDOUT' (newer). For a large
      // multipart upload on a slow connection the bytes often finish arriving
      // and the post is created server-side *after* we've already stopped
      // waiting — so telling the user "網絡連接失敗" is both wrong and likely to
      // make them re-post a duplicate. Surface it as its own TIMEOUT code with
      // a message that says the action may have gone through.
      const isTimeout =
        error.code === 'ECONNABORTED' ||
        error.code === 'ETIMEDOUT' ||
        /timeout/i.test(error.message || '');
      if (isTimeout) {
        // A read can't have "gone through" — telling someone who only opened
        // a page that their action may have been sent is confusing. Reads get
        // their own message (already retried once above); writes keep the
        // "maybe succeeded, don't resend" warning.
        const isRead = (error.config?.method || 'get').toLowerCase() === 'get';
        const timeoutError = new Error(
          isRead
            ? tr('載入逾時：伺服器回應太慢，可能正在啟動。請稍候幾秒再試一次。', 'Loading timed out: the server is responding slowly and may be starting up. Please wait a few seconds and try again.')
            : tr('連線逾時。你的操作可能已經送出——請重新整理確認，先不要重複送出以免重複。', 'The connection timed out. Your action may already have gone through. Please refresh to check, and don\'t resend yet to avoid duplicates.')
        ) as Error & { error_code?: string };
        timeoutError.error_code = 'TIMEOUT';
        throw timeoutError;
      }
      // Genuine network error (request left, nothing came back, not a timeout).
      const networkError = new Error(tr('網絡連接失敗，請檢查網絡連接', 'Network connection failed. Please check your connection')) as Error & { error_code?: string };
      networkError.error_code = 'NETWORK_ERROR';
      throw networkError;
    } else {
      // Other error
      const requestError = new Error(tr(`請求失敗：${error.message}`, `Request failed: ${error.message}`)) as Error & { error_code?: string };
      requestError.error_code = 'REQUEST_FAILED';
      throw requestError;
    }
  }
);

// Human therapist (心理諮商師) directory types
export type TherapistFocusArea =
  | 'family' | 'couple' | 'childhood' | 'individual'
  | 'sexuality' | 'parenting' | 'grief' | 'anxiety'
  | 'depression' | 'trauma' | 'addiction' | 'lgbtq'
  | 'career' | 'self_esteem';

export type TherapistIdentityStatus = 'unverified' | 'submitted' | 'verified' | 'rejected';

// Title + optional link, used by publications (source) and articles (url).
export interface TherapistLinkItem {
  title: string;
  url?: string;
  source?: string;
}

export interface Therapist {
  id: string;
  displayName: string;
  title?: string | null;
  focusAreas: TherapistFocusArea[];
  customSpecialties?: string[];
  languages: string[];
  yearsExperience?: number | null;
  bio?: string | null;
  photoUrl?: string | null;
  rateTwd: number;
  sessionMinutes: number;
  identityStatus?: TherapistIdentityStatus;
  // Rich profile sections (migration 048).
  introMessage?: string | null;
  approach?: string | null;
  about?: string | null;
  certifications?: string[];
  currentPositions?: string[];
  qualifications?: string[];
  training?: string[];
  publications?: TherapistLinkItem[];
  articles?: TherapistLinkItem[];
  acceptingNewClients?: boolean;
  createdAt: string;
}

export interface TherapistReview {
  id: string;
  reviewerDisplay: string;
  rating?: number | null;
  body: string;
  createdAt: string;
}

export interface TherapistReviewsResult {
  summary: { count: number; avgRating: number | null };
  canReview: boolean;
  alreadyReviewed: boolean;
  reviews: TherapistReview[];
}

// The therapist's own private view of their profile (GET /therapists/me).
export interface OwnTherapistProfile extends Therapist {
  licenseNo?: string | null;
  contactEmail: string;
  contactPhone?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'suspended';
  reviewNote?: string | null;
  emailVerified: boolean;
  identityDocuments: string[];
  identityStatus: TherapistIdentityStatus;
}

export interface TherapistApplicationInput {
  displayName: string;
  title?: string;
  licenseNo?: string;
  focusAreas: TherapistFocusArea[];
  customSpecialties?: string[];
  languages?: string[];
  yearsExperience?: number | null;
  bio?: string;
  photoUrl?: string;
  identityDocuments?: string[];
  rateTwd: number;
  sessionMinutes?: number;
  contactEmail: string;
  contactPhone?: string;
}

// Fields a therapist may edit on their own profile (PUT /therapists/me).
export interface TherapistProfileUpdate {
  displayName?: string;
  title?: string | null;
  focusAreas?: TherapistFocusArea[];
  customSpecialties?: string[];
  languages?: string[];
  yearsExperience?: number | null;
  bio?: string | null;
  photoUrl?: string | null;
  rateTwd?: number;
  sessionMinutes?: number;
  contactPhone?: string | null;
  // Rich profile sections (048).
  introMessage?: string | null;
  approach?: string | null;
  about?: string | null;
  certifications?: string[];
  currentPositions?: string[];
  qualifications?: string[];
  training?: string[];
  publications?: TherapistLinkItem[];
  articles?: TherapistLinkItem[];
  acceptingNewClients?: boolean;
}

export interface ConsultationRequestInput {
  focusArea?: TherapistFocusArea;
  message?: string;
  contactEmail?: string;
  preferredTime?: string;
}

// 公開問答 publish lifecycle. private → (client|therapist)_requested → published,
// or withdrawn. See migration 045 + routes/therapists.js publish handshake.
export type ConsultationPublicStatus =
  | 'private' | 'client_requested' | 'therapist_requested' | 'published' | 'withdrawn';

export interface TherapistConsultation {
  id: string;
  therapistId?: string;
  therapistName: string;
  therapistTitle?: string | null;
  therapistRateTwd?: number;
  therapistSessionMinutes?: number;
  requesterName?: string | null;
  role: 'therapist' | 'client';
  focusArea?: TherapistFocusArea | null;
  message?: string | null;
  preferredTime?: string | null;
  status: 'pending' | 'accepted' | 'declined' | 'completed' | 'cancelled' | 'no_show';
  respondedAt?: string | null;
  responseNote?: string | null;
  publicStatus?: ConsultationPublicStatus;
  publicTitle?: string | null;
  // Paid video session (046). bookingType 'free' = the no-charge chat.
  bookingType?: 'free' | 'scheduled';
  paymentStatus?: 'unpaid' | 'pending' | 'paid' | 'refunded' | 'failed';
  priceTwd?: number | null;
  meetingProvider?: 'zoom' | 'meet' | 'other' | null;
  meetingUrl?: string | null; // only present once paid
  messageCount: number;
  createdAt: string;
}

export type MeetingProvider = 'zoom' | 'meet' | 'other';

// 專屬心理師 (Dedicated therapist) — a couple's currently-linked therapist, who
// can read their non-private wall + 好好說話 content (and comment iff canComment).
export interface DedicatedTherapist {
  id: string;            // couple_therapists row id
  therapistId: string;
  displayName: string;
  title: string | null;
  photoUrl: string | null;
  canComment: boolean;
  addedBy: string | null;
  createdAt: string;
  // 專屬諮商空間 activity (GET only): newest message not sent by the caller,
  // open 下次要談 items, and whether a session is in progress.
  lastIncomingAt?: string | null;
  openAgendaCount?: number;
  sessionOpen?: boolean;
}

// The therapist's view of one couple who added them as dedicated therapist.
export interface TherapistClientCouple {
  coupleId: string;
  coupleName: string | null;
  partnerNames: string[];
  canComment: boolean;
  since: string;
}

export interface TherapistEarnings {
  introSessionsUsed: number;
  introSessionsRemaining: number;
  currentFeeRate: number;
  paidSessionCount: number;
  totalNetTwd: number;
  sessions: {
    id: string;
    priceTwd: number;
    feeRate: number;
    platformFeeTwd: number;
    therapistNetTwd: number;
    paidAt: string | null;
    status: string;
  }[];
}

export interface ConsultationMessage {
  id: string;
  senderId: string;
  senderName: string;
  body: string;
  createdAt: string;
  isTherapist: boolean;
  isMine: boolean;
  event: { id: string; title: string; summary: string } | null;
}

export interface ConsultationThread {
  role: 'therapist' | 'client';
  therapistName: string;
  currentUserId: string;
  publicStatus?: ConsultationPublicStatus;
  publicTitle?: string | null;
  messages: ConsultationMessage[];
}

// --- 公開問答 (Public Q&A) read-only browse types ---

export type PublicQaSource = 'consultation' | 'event' | 'wall';

export interface PublicQaThreadSummary {
  id: string;
  source: PublicQaSource;
  title: string;
  focusArea?: TherapistFocusArea | null;
  publishedAt: string;
  // null for couple-shared (event/wall) threads, which have no therapist.
  therapist: { id: string; displayName: string; title?: string | null; photoUrl?: string | null } | null;
  preview: string;
  messageCount: number;
  helpfulCount: number;
}

export interface PublicQaMessage {
  id: string;
  body: string;
  createdAt: string;
  isTherapist: boolean;
  isAi?: boolean;
  senderName: string; // therapist name, "匿名個案", "匿名 A/B", or "AI 諮商師"
}

export interface PublicQaThread {
  id: string;
  source: PublicQaSource;
  title: string;
  focusArea?: TherapistFocusArea | null;
  publishedAt: string;
  helpfulCount: number;
  hasVoted: boolean;
  therapist: { id: string; displayName: string; title?: string | null; photoUrl?: string | null } | null;
  messages: PublicQaMessage[];
}

export interface PublicQaListResult {
  page: number;
  hasMore: boolean;
  threads: PublicQaThreadSummary[];
}

export interface LoveWish {
  id: string;
  content: string;
}

export interface RelationshipSummary {
  paired: boolean;
  partnerNickname?: string | null;
  daysSinceIntimacy?: number | null;
  daysSinceAppreciation?: number | null;
  positive14?: number;
  negative14?: number;
  openConflicts?: number;
  checkin?: {
    myLastDays: number | null;
    coupleLastDays: number | null;
    periodDays: number;
    overdue: boolean;
  };
}

export interface RelationshipCheckin {
  id: string;
  nickname: string;
  isMine: boolean;
  trust: number;
  commitment: number;
  connection: number;
  note: string | null;
  createdAt: string;
}

export interface GoodwillGroup {
  kind: string;
  label: string;
  why: string;
  count: number;
  items: { text: string; who?: string; at: string; resolved?: boolean }[];
}

// ---- 情緒深潛 Emotional Deep Dive ----
export type DeepDiveStep =
  | 'CURRENT_EMOTION' | 'DEEPER_EMOTION' | 'FAMILIARITY_CHECK' | 'MEMORY_EXPLORATION'
  | 'PAST_PERSON' | 'PAST_LETTER' | 'COMPASSION_LETTER' | 'CURRENT_NEED' | 'PARTNER_LETTER'
  | 'SHARED' | 'PARTNER_READING' | 'PARTNER_MIRROR' | 'PARTNER_VALIDATION'
  | 'PARTNER_RESPONSE' | 'REPAIR' | 'COMPLETED';

export type DeepDiveStatus =
  | 'in_progress' | 'shared' | 'partner_reading' | 'partner_responded' | 'completed' | 'abandoned';

export interface DeepDiveCurrentNeed { type?: string; custom?: string }

export interface DeepDiveState {
  situation?: string;
  current_emotions?: string[];
  deeper_emotions?: string[];
  familiarity?: string;
  memory_text?: string;
  past_person?: string;
  current_need?: DeepDiveCurrentNeed;
  repair?: { shared_understanding?: string; agreed_action?: string };
  skipped?: string[];
}

export interface DeepDiveValidation { knew_now?: string; didnt_know?: string; want_you_to_know?: string }

export interface DeepDivePartnerResponse {
  mirror: string | null;
  validation: DeepDiveValidation | null;
  response: string | null;
  status: 'reading' | 'mirrored' | 'validated' | 'responded';
}

export interface DeepDiveJourney {
  id: string;
  role: 'owner' | 'partner';
  status: DeepDiveStatus;
  current_step: DeepDiveStep;
  event_id?: string | null;
  state?: DeepDiveState;
  letters?: {
    past: { content: string; status: string } | null;
    compassion: { content: string; status: string } | null;
    partner: { content: string; status: string; visibility: string } | null;
  };
  // Partner-view only: the shared letter + the owner's stated need.
  partner_letter?: { content: string; updated_at: string } | null;
  current_need?: DeepDiveCurrentNeed | null;
  partner_response: DeepDivePartnerResponse | null;
  created_at: string;
  updated_at: string;
}

export interface DeepDiveReflection { reflection: string; question: string }
export interface DeepDiveLetterAi { letter: string }
export interface DeepDiveInboxItem { id: string; status: DeepDiveStatus; updated_at: string; from_nickname: string }

// API Service Class
class ApiService {
  private throwApiError(error: unknown, fallbackMessage: string): never {
    const typedError = error as Error & { error_code?: string; data?: unknown; response?: { data?: ApiError } };
    if (typedError?.error_code || typedError?.message) {
      throw typedError;
    }

    const responseData = (typedError as { response?: { data?: ApiError } })?.response?.data;
    const nestedError = responseData?.error && typeof responseData.error === 'object' ? responseData.error : undefined;
    const stringError = typeof responseData?.error === 'string' ? responseData.error : undefined;
    const responseMessage = responseData?.message || stringError || nestedError?.message;
    const responseCode = responseData?.error_code || nestedError?.code;

    if (responseMessage) {
      const enrichedError = new Error(responseMessage) as Error & { error_code?: string };
      enrichedError.error_code = responseCode;
      throw enrichedError;
    }

    throw new Error(fallbackMessage);
  }

  // Intimate Records
  async getIntimateRecords(): Promise<IntimateRecord[]> {
    try {
      // The whole history: the calendar pages through months and the stats
      // (平均間隔, 總記錄…) need every record, not the server's default 20.
      const response = await apiClient.get('/love-moments', { params: { limit: 2000 } });
      
      // Handle the backend response format { success: true, love_moments: [...] }
      const loveMoments = response.data?.love_moments || response.data;
      if (!Array.isArray(loveMoments)) {
        console.error('Expected array but got:', typeof loveMoments, loveMoments);
        throw new Error(tr('獲取記錄數據格式錯誤', 'The record data came back in an unexpected format'));
      }
      
      return loveMoments.map((record, index) => {
        try {
          return this.transformApiRecord(record);
        } catch (transformError) {
          console.error(`Error transforming record at index ${index}:`, transformError, record);
          throw new Error(tr(`記錄轉換失敗 (索引 ${index})`, `Couldn't convert a record (index ${index})`));
        }
      });
    } catch (error: unknown) {
      console.error('Failed to fetch intimate records:', error);
      this.throwApiError(error, tr('無法獲取愛的時光記錄', 'Couldn\'t load your moments'));
    }
  }

  async getIntimateRecord(id: string): Promise<IntimateRecord> {
    try {
      if (!id) {
        throw new Error(tr('記錄ID不能為空', 'The record ID can\'t be empty'));
      }
      const response = await apiClient.get(`/love-moments/${id}`);
      return this.transformApiRecord(response.data);
    } catch (error: unknown) {
      console.error('Failed to fetch intimate record:', error);
      this.throwApiError(error, tr('無法獲取記錄詳情', 'Couldn\'t load the record details'));
    }
  }

  // Set, change or clear the caller's 快速回應 on a record. A partial update:
  // send only the field you're changing. Throws so the caller can roll back its
  // optimistic state and surface the server's specific message — the
  // interceptor preserves error_code.
  async setIntimateRecordResponse(
    momentId: string,
    patch: { reaction?: MomentReactionKey | null; note?: string | null }
  ): Promise<{ my_response: MomentResponse | null; partner_response: MomentResponse | null }> {
    const response = await apiClient.put(`/love-moments/${momentId}/response`, patch);
    return {
      my_response: response.data?.my_response ?? null,
      partner_response: response.data?.partner_response ?? null,
    };
  }

  // 感受小調查: answer (or re-answer) "剛剛的感覺如何？". Throws with the
  // server's specific message + error_code preserved by the interceptor.
  async answerMomentCheckin(
    momentId: string,
    answer: MomentCheckinAnswer
  ): Promise<{ my_checkin: MomentCheckin | null; partner_checkin: MomentCheckin | null }> {
    const response = await apiClient.put(`/love-moments/${momentId}/checkin`, answer);
    return {
      my_checkin: response.data?.my_checkin ?? null,
      partner_checkin: response.data?.partner_checkin ?? null,
    };
  }

  // 這次不填 — closes the prompt for good.
  async dismissMomentCheckin(momentId: string): Promise<void> {
    await apiClient.post(`/love-moments/${momentId}/checkin/dismiss`);
  }

  // `clientId` is this save's own record id. The server treats a second create
  // with the same id as the same record, so a save can be sent again safely:
  // automatically once here after a dropped connection, or by the person
  // pressing 保存 again on the form that is still open.
  async createIntimateRecord(
    record: Omit<IntimateRecord, 'id' | 'timestamp'>,
    clientId: string = newRecordClientId(),
  ): Promise<IntimateRecord> {
    try {
      // Validate required fields
      if (!record.date || !record.time) {
        throw new Error(tr('請填寫必要的記錄信息（日期、時間）', 'Please fill in the required details (date, time)'));
      }

      const apiPayload = {
        client_id: clientId,
        moment_date: new Date(`${record.date}T${record.time}`).toISOString(),
        notes: record.notes?.trim() || null,
        description: record.description?.trim(),
        duration: record.duration?.trim(),
        location: record.location?.trim(),
        roleplay_script: record.roleplayScript?.trim(),
        activity_type: record.activityType || 'regular',
        photo_id: record.photoId ?? null, // link the uploaded photo, if any
      };

      let response;
      try {
        response = await apiClient.post('/love-moments', apiPayload);
      } catch (firstError: unknown) {
        // NETWORK_ERROR = no answer at all. In production (Dec 2026) Safari
        // failed this POST in 25 ms after the form sat open for two minutes:
        // a stale connection, the request never reached the server. Writes are
        // otherwise never retried, but this one carries client_id, so a repeat
        // can't duplicate the record. A TIMEOUT is not retried here: that
        // request may still be running, and the form stays open for the
        // person to press 保存 again (also deduped).
        if ((firstError as { error_code?: string })?.error_code !== 'NETWORK_ERROR') throw firstError;
        clientLog('love_moment.create_retry', { reason: 'NETWORK_ERROR' }, 'warn');
        await new Promise((resolve) => setTimeout(resolve, 800));
        response = await apiClient.post('/love-moments', apiPayload);
        clientLog('love_moment.create_retry_ok', { deduped: !!response.data?.deduped });
      }
      if (import.meta.env.DEV) console.log('Create record API response:', response.data);

      // The API returns {success: true, message: "...", love_moment: {...}}
      // We need to extract the love_moment object
      const recordData = response.data.love_moment || response.data;
      return this.transformApiRecord(recordData);
    } catch (error: unknown) {
      console.error('Failed to create intimate record:', error);
      this.throwApiError(error, tr('無法創建愛的時光記錄', 'Couldn\'t create the record'));
    }
  }

  async updateIntimateRecord(id: string, record: Partial<IntimateRecord>): Promise<void> {
    try {
      if (!id) throw new Error(tr('記錄ID不能為空', 'The record ID can\'t be empty'));

      const apiPayload: Record<string, unknown> = {};
      if (record.date && record.time) {
        apiPayload.moment_date = new Date(`${record.date}T${record.time}`).toISOString();
      }
      if (record.notes !== undefined) apiPayload.notes = record.notes?.trim() || null;
      if (record.description !== undefined) apiPayload.description = record.description?.trim() || null;
      if (record.duration !== undefined) apiPayload.duration = record.duration?.trim() || null;
      if (record.location !== undefined) apiPayload.location = record.location?.trim() || null;
      if (record.roleplayScript !== undefined) apiPayload.roleplay_script = record.roleplayScript?.trim() || null;
      // photoId '' clears the photo; a real id links a (newly uploaded) photo.
      if (record.photoId !== undefined) apiPayload.photo_id = record.photoId || null;

      await apiClient.put(`/love-moments/${id}`, apiPayload);
    } catch (error: unknown) {
      console.error('Failed to update intimate record:', error);
      this.throwApiError(error, tr('無法更新記錄', 'Couldn\'t update the record'));
    }
  }

  async deleteIntimateRecord(id: string): Promise<void> {
    try {
      if (!id) throw new Error(tr('記錄ID不能為空', 'The record ID can\'t be empty'));
      await apiClient.delete(`/love-moments/${id}`);
    } catch (error: unknown) {
      console.error('Failed to delete intimate record:', error);
      this.throwApiError(error, tr('無法刪除記錄', 'Couldn\'t delete the record'));
    }
  }

  // Recent activity feed (user + partner) for the profile 最近動態 section.
  async getActivityFeed(): Promise<ActivityItem[]> {
    try {
      const response = await apiClient.get('/activity');
      return (response.data?.activities || []) as ActivityItem[];
    } catch (error: unknown) {
      console.error('Failed to fetch activity feed:', error);
      this.throwApiError(error, tr('無法獲取最近動態', 'Couldn\'t load recent activity'));
    }
  }

  // Cycle (period) records
  async getCycleRecords(): Promise<CycleRecord[]> {
    try {
      const response = await apiClient.get('/cycle-records');
      const rows = (response.data?.cycle_records || []) as ApiCycleRecord[];
      return rows.map(this.transformCycleRecord);
    } catch (error: unknown) {
      console.error('Failed to fetch cycle records:', error);
      this.throwApiError(error, tr('無法獲取週期紀錄', 'Couldn\'t load cycle records'));
    }
  }

  async createCycleRecord(input: { startDate: string; lengthDays?: number; notes?: string }): Promise<CycleRecord> {
    try {
      if (!input.startDate) throw new Error(tr('請選擇週期開始日', 'Please choose a cycle start date'));
      const response = await apiClient.post('/cycle-records', {
        start_date: input.startDate,
        length_days: input.lengthDays ?? 5,
        notes: input.notes?.trim() || null,
      });
      const row = (response.data?.cycle_record || response.data) as ApiCycleRecord;
      return this.transformCycleRecord(row);
    } catch (error: unknown) {
      console.error('Failed to create cycle record:', error);
      this.throwApiError(error, tr('無法建立週期紀錄', 'Couldn\'t create the cycle record'));
    }
  }

  async updateCycleRecord(id: string, input: Partial<{ startDate: string; lengthDays: number; notes: string }>): Promise<void> {
    try {
      if (!id) throw new Error(tr('紀錄ID不能為空', 'The record ID can\'t be empty'));
      const payload: Record<string, unknown> = {};
      if (input.startDate !== undefined) payload.start_date = input.startDate;
      if (input.lengthDays !== undefined) payload.length_days = input.lengthDays;
      if (input.notes !== undefined) payload.notes = input.notes?.trim() || null;
      await apiClient.put(`/cycle-records/${id}`, payload);
    } catch (error: unknown) {
      console.error('Failed to update cycle record:', error);
      this.throwApiError(error, tr('無法更新週期紀錄', 'Couldn\'t update the cycle record'));
    }
  }

  async deleteCycleRecord(id: string): Promise<void> {
    try {
      if (!id) throw new Error(tr('紀錄ID不能為空', 'The record ID can\'t be empty'));
      await apiClient.delete(`/cycle-records/${id}`);
    } catch (error: unknown) {
      console.error('Failed to delete cycle record:', error);
      this.throwApiError(error, tr('無法刪除週期紀錄', 'Couldn\'t delete the cycle record'));
    }
  }

  // 想要指數 (desire gauge) — routes/desire-gauge.js. { available: false } for
  // couples an admin hasn't switched it on for.
  async getDesireGauge(): Promise<DesireGaugeState> {
    try {
      const response = await apiClient.get('/desire-gauge');
      const data = response.data || {};
      if (!data.available) return { available: false };
      return { available: true, paired: !!data.paired, me: data.me, partner: data.partner ?? null };
    } catch (error: unknown) {
      console.error('Failed to fetch desire gauge:', error);
      this.throwApiError(error, tr('想要指數暫時載入失敗，請重新整理頁面再試一次', 'Couldn\'t load the desire gauge. Refresh the page and try again'));
    }
  }

  async updateDesireGauge(patch: Partial<Pick<MyGauge, 'enabled' | 'cadence_days' | 'display_name' | 'color' | 'notify_message'>>): Promise<Omit<MyGauge, 'resets'>> {
    try {
      const response = await apiClient.put('/desire-gauge', patch);
      return response.data?.me;
    } catch (error: unknown) {
      console.error('Failed to update desire gauge:', error);
      this.throwApiError(error, tr('想要指數設定沒有存成功，請稍後再試一次', 'Your desire gauge settings weren\'t saved. Try again in a moment'));
    }
  }

  async createDesireGaugeReset(input: { resetDate?: string; note?: string }): Promise<MyGauge['resets'][number]> {
    try {
      const response = await apiClient.post('/desire-gauge/resets', {
        reset_date: input.resetDate,
        note: input.note?.trim() || null,
      });
      return response.data?.reset;
    } catch (error: unknown) {
      console.error('Failed to reset desire gauge:', error);
      this.throwApiError(error, tr('歸零沒有存成功，量條維持原狀。請稍後再試一次', 'The reset wasn\'t saved, so the gauge is unchanged. Try again in a moment'));
    }
  }

  async deleteDesireGaugeReset(id: string): Promise<void> {
    try {
      await apiClient.delete(`/desire-gauge/resets/${id}`);
    } catch (error: unknown) {
      console.error('Failed to delete desire gauge reset:', error);
      this.throwApiError(error, tr('歸零紀錄沒有刪除成功，請稍後再試一次', 'The reset wasn\'t deleted. Try again in a moment'));
    }
  }

  // 每日狀態 — mine + the partner's SHARED rows for a date range.
  async getDayStatuses(from: string, to: string): Promise<{ mine: DayStatus[]; partner: DayStatus[] }> {
    try {
      const response = await apiClient.get('/day-status', { params: { from, to } });
      return {
        mine: ((response.data?.mine || []) as ApiDayStatus[]).map(toDayStatus),
        partner: ((response.data?.partner || []) as ApiDayStatus[]).map(toDayStatus),
      };
    } catch (error: unknown) {
      console.error('Failed to fetch day statuses:', error);
      this.throwApiError(error, tr('無法載入每日狀態，請稍後再試', 'Couldn\'t load daily status. Please try again in a moment'));
    }
  }

  // Upsert the caller's own status. Present fields overwrite (null clears);
  // returns null when both mood and intention end up empty (row deleted).
  async saveDayStatus(
    date: string,
    patch: Partial<{ mood: DayMood | null; intimacyIntention: IntimacyIntention | null; sharingEnabled: boolean }>
  ): Promise<DayStatus | null> {
    try {
      const payload: Record<string, unknown> = {};
      if (patch.mood !== undefined) payload.mood = patch.mood;
      if (patch.intimacyIntention !== undefined) payload.intimacy_intention = patch.intimacyIntention;
      if (patch.sharingEnabled !== undefined) payload.sharing_enabled = patch.sharingEnabled;
      const response = await apiClient.put(`/day-status/${date}`, payload);
      const row = response.data?.day_status as ApiDayStatus | null | undefined;
      return row ? toDayStatus(row) : null;
    } catch (error: unknown) {
      console.error('Failed to save day status:', error);
      this.throwApiError(error, tr('無法儲存每日狀態，請稍後再試', 'Couldn\'t save your daily status. Please try again in a moment'));
    }
  }

  async clearDayStatus(date: string): Promise<void> {
    try {
      await apiClient.delete(`/day-status/${date}`);
    } catch (error: unknown) {
      console.error('Failed to clear day status:', error);
      this.throwApiError(error, tr('無法清除每日狀態，請稍後再試', 'Couldn\'t clear your daily status. Please try again in a moment'));
    }
  }

  private transformCycleRecord(row: ApiCycleRecord): CycleRecord {
    return {
      id: String(row.id),
      trackedBy: String(row.tracked_by),
      startDate: String(row.start_date).slice(0, 10),
      lengthDays: Number(row.length_days),
      notes: row.notes || undefined,
      createdAt: row.created_at,
    };
  }

  // Photo Upload
  async uploadPhoto(file: File, caption?: string): Promise<{ id: string; url: string }> {
    try {
      // Validate file
      if (!file) {
        throw new Error(tr('請選擇要上傳的照片', 'Please choose a photo to upload'));
      }
      
      // Check file size (max 10MB)
      const maxSize = 10 * 1024 * 1024;
      if (file.size > maxSize) {
        throw new Error(tr('照片文件大小不能超過10MB', 'Photos can\'t be larger than 10MB'));
      }
      
      // Check file type
      const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
      if (!allowedTypes.includes(file.type)) {
        throw new Error(tr('只支持 JPEG、PNG 和 WebP 格式的照片', 'Only JPEG, PNG and WebP photos are supported'));
      }

      const formData = new FormData();
      formData.append('photo', file);
      if (caption?.trim()) {
        formData.append('caption', caption.trim());
      }
      formData.append('memory_date', new Date().toISOString());

      const response = await apiClient.post('/photos/upload', formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
        timeout: 30000, // Extended timeout for file upload
      });

      // Backend returns { success, photo: { id, file_path, ... } }.
      const photo = response.data?.photo;
      if (!photo?.id || !photo?.file_path) {
        throw new Error(tr('上傳成功但未獲取到照片資訊', 'The upload succeeded but no photo details came back'));
      }

      return { id: photo.id, url: photo.file_path };
    } catch (error: unknown) {
      console.error('Failed to upload photo:', error);
      this.throwApiError(error, tr('照片上傳失敗', 'Photo upload failed'));
    }
  }

  // Upload a base64 data URL (e.g. a canvas-compressed image) by converting it
  // to a File first, then reusing uploadPhoto. Used by the record create + edit
  // flows so both share one upload path.
  async uploadPhotoDataUrl(dataUrl: string, caption?: string): Promise<{ id: string; url: string }> {
    const base64 = dataUrl.split(',')[1];
    const mime = dataUrl.split(';')[0].split(':')[1] || 'image/jpeg';
    const bytes = atob(base64);
    const arr = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
    const file = new File([new Blob([arr], { type: mime })], 'photo.jpg', { type: mime });
    return this.uploadPhoto(file, caption);
  }

  // Nicknames
  async getNicknames(coupleData?: CoupleResponse): Promise<{
    partner1: string;
    partner2: string;
    partner1Gender?: string;
    partner2Gender?: string;
  }> {
    try {
      // Use provided couple data if available, otherwise fetch from backend
      const couple = coupleData || await this.getCouple();

      // Get current user info from localStorage
      const currentUserIdValue = currentUserId();

      let currentUserNickname = tr('親愛的', 'Dear');
      let partnerNickname = tr('寶貝', 'Babe');
      let currentUserGender: string | undefined;
      let partnerGender: string | undefined;

      if (currentUserIdValue && couple) {
        // Determine which user in the couple is the current user
        if (couple.user1Id === currentUserIdValue) {
          currentUserNickname = couple.user1Nickname || tr('親愛的', 'Dear');
          partnerNickname = couple.user2Nickname || tr('寶貝', 'Babe');
          currentUserGender = couple.user1Gender;
          partnerGender = couple.user2Gender;
        } else if (couple.user2Id === currentUserIdValue) {
          currentUserNickname = couple.user2Nickname || tr('親愛的', 'Dear');
          partnerNickname = couple.user1Nickname || tr('寶貝', 'Babe');
          currentUserGender = couple.user2Gender;
          partnerGender = couple.user1Gender;
        }
      }

      return {
        partner1: currentUserNickname, // partner1 always represents current user
        partner2: partnerNickname,     // partner2 always represents partner
        partner1Gender: currentUserGender,
        partner2Gender: partnerGender
      };
    } catch {
      // Not paired yet or error — backend is the only source of truth, so
      // surface the defaults instead of caching client-side.
      return { partner1: tr('親愛的', 'Dear'), partner2: tr('寶貝', 'Babe') };
    }
  }

  async updateNicknames(nicknames: { partner1?: string; partner2?: string }): Promise<void> {
    if (!currentUserId()) return;

    // partner1 always represents the current user (see getNicknames convention).
    const myNickname = nicknames.partner1?.trim();
    if (!myNickname || myNickname.length < 2) return;

    await apiClient.put('/couples/nicknames', { nickname: myNickname });
  }

  // 存款 — personal deposit accounts (routes/coins.js). Money only moves by a
  // person: 感謝存款, 申請存款 (partner confirms) and 兌換禮品 (partner agrees).
  async getCoinBalance(): Promise<{ balance: number; available: number; paired: boolean }> {
    try {
      const response = await apiClient.get('/coins/balance');
      return {
        balance: response.data.balance || 0,
        available: response.data.available || 0,
        paired: !!response.data.paired,
      };
    } catch (error) {
      console.error('Failed to fetch deposit balance:', error);
      throw error;
    }
  }

  async getDepositSummary(): Promise<DepositSummary> {
    try {
      const response = await apiClient.get('/coins/summary');
      const d = response.data;
      return {
        paired: !!d.paired,
        me: d.me || { balance: 0, available: 0 },
        partner: d.partner || null,
        average: d.average || 0,
        weekDelta: d.week_delta || 0,
        awaitingMe: d.awaiting_me || [],
        awaitingPartner: d.awaiting_partner || [],
        recent: d.recent || [],
      };
    } catch (error) {
      console.error('Failed to fetch deposit summary:', error);
      throw error;
    }
  }

  // kind 'thanks' pays into the partner's account; 'request' asks the partner
  // to pay into mine. `idempotencyKey` (one per user intent) makes a retried
  // submit a no-op server-side instead of a second deposit.
  async createDeposit(input: { kind: 'thanks' | 'request'; amount: number; note: string }, idempotencyKey: string): Promise<DepositTransaction | null> {
    try {
      const response = await apiClient.post('/coins/deposits', { ...input, idempotency_key: idempotencyKey });
      return response.data.transaction || null;
    } catch (error) {
      console.error('Failed to create deposit:', error);
      throw error;
    }
  }

  async requestRedemption(gift: { title: string; icon: string; cost: number }, idempotencyKey: string): Promise<DepositTransaction | null> {
    try {
      const response = await apiClient.post('/coins/redemptions', {
        gift_title: gift.title,
        gift_icon: gift.icon,
        cost: gift.cost,
        idempotency_key: idempotencyKey,
      });
      return response.data.transaction || null;
    } catch (error) {
      console.error('Failed to request redemption:', error);
      throw error;
    }
  }

  async respondToDeposit(id: string, decision: 'confirm' | 'decline'): Promise<DepositTransaction> {
    try {
      const response = await apiClient.post(`/coins/transactions/${id}/respond`, { decision });
      return response.data.transaction;
    } catch (error) {
      console.error('Failed to respond to deposit:', error);
      throw error;
    }
  }

  // 自動存入設定: how much I auto-deposit into my partner's account when they
  // do each kind of positive interaction (default 1, 0 = off).
  async getLoveBankRates(): Promise<Record<string, number>> {
    try {
      const response = await apiClient.get('/coins/rates');
      return response.data.rates || {};
    } catch (error) {
      console.error('Failed to fetch love bank rates:', error);
      throw error;
    }
  }

  async updateLoveBankRates(rates: Record<string, number>): Promise<Record<string, number>> {
    try {
      const response = await apiClient.put('/coins/rates', { rates });
      return response.data.rates || rates;
    } catch (error) {
      console.error('Failed to update love bank rates:', error);
      throw error;
    }
  }

  async cancelDeposit(id: string): Promise<DepositTransaction> {
    try {
      const response = await apiClient.post(`/coins/transactions/${id}/cancel`);
      return response.data.transaction;
    } catch (error) {
      console.error('Failed to cancel deposit:', error);
      throw error;
    }
  }

  // Achievements
  async getAchievements(): Promise<unknown> {
    try {
      const response = await apiClient.get('/achievements');
      return response.data;
    } catch (error) {
      console.error('Failed to fetch achievements:', error);
      throw error;
    }
  }

  // Statistics
  async getStats(): Promise<unknown> {
    try {
      const response = await apiClient.get('/stats');
      return response.data;
    } catch (error) {
      console.error('Failed to fetch stats:', error);
      throw error;
    }
  }

  async getMonthlyStats(): Promise<unknown[]> {
    try {
      const response = await apiClient.get('/stats/monthly');
      return response.data || [];
    } catch (error) {
      console.error('Failed to fetch monthly stats:', error);
      throw error;
    }
  }

  async getWeeklyStats(): Promise<unknown[]> {
    try {
      const response = await apiClient.get('/stats/weekly');
      return response.data || [];
    } catch (error) {
      console.error('Failed to fetch weekly stats:', error);
      throw error;
    }
  }

  // Authentication
  async login(email: string, password: string): Promise<{ token: string; user: unknown }> {
    const response = await apiClient.post('/auth/login', { email, password });
    const { token, user, tokenExpiresAt } = response.data;
    persistAuth(token, user, tokenExpiresAt);
    return { token, user };
  }

  async register(email: string, nickname: string, password: string): Promise<{ token: string; user: unknown }> {
    const response = await apiClient.post('/auth/register', { email, nickname, password });
    const { token, user, tokenExpiresAt } = response.data;
    persistAuth(token, user, tokenExpiresAt);
    return { token, user };
  }

  async logout(): Promise<void> {
    // Stop 手機推播 to this device before the token goes: otherwise the next
    // person to use this phone keeps getting the old account's notifications.
    // Best-effort and short: logout must never hang on it.
    try {
      const endpoint = await unsubscribeThisDevice();
      if (endpoint) await apiClient.post('/push/unsubscribe', { endpoint }, { timeout: 3000 });
    } catch (error: unknown) {
      console.warn('[push] unsubscribe on logout failed', error);
    }
    clearAuthStorage();
    resetSessionExpiredGuard();
  }

  // Re-send the email-verification link to the logged-in user.
  async resendVerification(): Promise<{ success: boolean; message: string; alreadyVerified?: boolean }> {
    const response = await apiClient.post('/auth/resend-verification', {});
    return response.data;
  }

  // Start a password reset. Always resolves (the backend never reveals whether
  // the email exists) — surface the generic message to the user.
  async forgotPassword(email: string): Promise<{ success: boolean; message: string }> {
    const response = await apiClient.post('/auth/forgot-password', { email });
    return response.data;
  }

  // Lightweight session-validity probe — hits GET /auth/me. If the token is
  // no longer accepted, the response interceptor will dispatch the global
  // expiration event; callers don't need to handle the failure themselves.
  async getCurrentUser(): Promise<unknown> {
    const response = await apiClient.get('/auth/me');
    return response.data?.user;
  }

  // Today's shared AI budget (icebreaker / rewrite / acceptance / counselor
  // all draw from the same pool). Powers the「今日剩 N 次」hint.
  async getAiUsageToday(): Promise<AiUsageToday> {
    const response = await apiClient.get('/ai-usage/today');
    return response.data.usage as AiUsageToday;
  }

  // --- 關係解方手冊 Relationship Playbook ---
  // Library + detail are public (no login; guest mode passes them through to
  // the server). Saves and reflections are private to the signed-in user.

  async getPlaybooks(): Promise<PlaybookLibrary> {
    const response = await apiClient.get('/playbooks');
    return { playbooks: response.data.playbooks || [], categories: response.data.categories || [] };
  }

  async getPlaybook(slug: string): Promise<Playbook> {
    const response = await apiClient.get(`/playbooks/${encodeURIComponent(slug)}`);
    return response.data.playbook as Playbook;
  }

  async getMyPlaybooks(): Promise<MyPlaybooks> {
    const response = await apiClient.get('/playbooks/me');
    return { saved: response.data.saved || [], reflections: response.data.reflections || [] };
  }

  async savePlaybook(slug: string): Promise<void> {
    await apiClient.put(`/playbooks/${encodeURIComponent(slug)}/save`);
  }

  async unsavePlaybook(slug: string): Promise<void> {
    await apiClient.delete(`/playbooks/${encodeURIComponent(slug)}/save`);
  }

  async getPlaybookReflections(slug: string): Promise<PlaybookReflection[]> {
    const response = await apiClient.get(`/playbooks/${encodeURIComponent(slug)}/reflections`);
    return (response.data.reflections || []) as PlaybookReflection[];
  }

  async createPlaybookReflection(
    slug: string,
    input: { experience: string; answers: { question: string; answer: string }[] },
  ): Promise<PlaybookReflection> {
    const response = await apiClient.post(`/playbooks/${encodeURIComponent(slug)}/reflections`, input);
    return response.data.reflection as PlaybookReflection;
  }

  async deletePlaybookReflection(id: string): Promise<void> {
    await apiClient.delete(`/playbooks/reflections/${encodeURIComponent(id)}`);
  }

  // --- 真實故事 (Relationship Wisdom Archive) ---

  async getStories(params: {
    q?: string;
    tag?: string;
    kind?: StoryKind;
    sort?: 'latest' | 'helpful' | 'most_read';
    page?: number;
  } = {}): Promise<{ stories: StorySummary[]; hasMore: boolean; featured?: StorySummary[] }> {
    const response = await apiClient.get('/stories', { params });
    return response.data;
  }

  async getStory(id: string): Promise<StoryDetailData> {
    const response = await apiClient.get(`/stories/${id}`);
    return response.data.story as StoryDetailData;
  }

  async createStory(input: {
    title: string;
    tags: string[];
    sections: StorySections;
  }): Promise<{ story: { id: string; title: string }; aiInsights: { insights: StoryInsight[] } | null; aiSkipped: boolean }> {
    const response = await apiClient.post('/stories', input);
    return response.data;
  }

  // 好文分享: share a plain-text article you found. Stored verbatim (no AI
  // split), rides the same detail/vote/comment surface as stories.
  async createArticle(input: {
    title: string;
    body: string;
    tags: string[];
    sourceUrl?: string;
    sourceAuthor?: string;
  }): Promise<{ story: { id: string; title: string; kind: StoryKind } }> {
    const response = await apiClient.post('/stories/article', input);
    return response.data;
  }

  // Freeform mode: paste the whole story, AI splits it into the 6 sections.
  async structureStory(rawText: string): Promise<StorySections> {
    const response = await apiClient.post('/stories/structure', { rawText });
    return response.data.sections as StorySections;
  }

  async voteStory(id: string, voteType: StoryVoteType): Promise<{ voted: boolean; counts: StoryVoteCounts }> {
    const response = await apiClient.post(`/stories/${id}/vote`, { voteType });
    return response.data;
  }

  async commentStory(id: string, body: string): Promise<StoryComment> {
    const response = await apiClient.post(`/stories/${id}/comments`, { body });
    return response.data.comment as StoryComment;
  }

  async deleteStory(id: string): Promise<void> {
    await apiClient.delete(`/stories/${id}`);
  }

  async getMyStories(): Promise<MyStoriesResult> {
    const response = await apiClient.get('/stories/mine');
    return response.data as MyStoriesResult;
  }

  async reportStory(id: string, reason: string, detail?: string): Promise<void> {
    await apiClient.post(`/stories/${id}/report`, { reason, detail });
  }

  async reportStoryComment(id: string, reason: string, detail?: string): Promise<void> {
    await apiClient.post(`/stories/comments/${id}/report`, { reason, detail });
  }

  // --- 真實情侶會怎麼做 (Community polls) ---

  async getPolls(): Promise<CommunityPoll[]> {
    const response = await apiClient.get('/polls');
    return response.data.polls as CommunityPoll[];
  }

  async getPoll(id: string): Promise<CommunityPoll> {
    const response = await apiClient.get(`/polls/${id}`);
    return response.data.poll as CommunityPoll;
  }

  async votePoll(id: string, optionId: string): Promise<CommunityPoll> {
    const response = await apiClient.post(`/polls/${id}/vote`, { optionId });
    return response.data.poll as CommunityPoll;
  }

  async addPollVoice(id: string, body: string, optionId?: string | null): Promise<PollVoice> {
    const response = await apiClient.post(`/polls/${id}/voices`, { body, optionId: optionId ?? null });
    return response.data.voice as PollVoice;
  }

  async reportPollVoice(id: string, reason: string): Promise<void> {
    await apiClient.post(`/polls/voices/${id}/report`, { reason });
  }

  // Token validation
  hasValidToken(): boolean {
    const token = localStorage.getItem('authToken');
    const authState = localStorage.getItem('authState');
    
    if (!token || !authState) {
      // Clean up if either is missing
      localStorage.removeItem('authToken');
      localStorage.removeItem('authUser');
      localStorage.removeItem('authState');
      return false;
    }
    
    return true;
  }

  private transformApiRecord(apiRecord: ApiIntimateRecord): IntimateRecord {
    // Handle both the expected ApiIntimateRecord and actual backend response
    console.log('Transforming API record:', apiRecord); // Debug log to see the raw response

    // Safely parse the date with fallback
    let momentDate: Date;
    if (apiRecord.moment_date) {
      momentDate = new Date(apiRecord.moment_date);
      // Check if date is valid
      if (isNaN(momentDate.getTime())) {
        console.warn('Invalid moment_date received:', apiRecord.moment_date);
        momentDate = new Date(); // Fallback to current date
      }
    } else {
      console.warn('No moment_date in API response, using current date');
      momentDate = new Date(); // Fallback to current date
    }

    // Generate a safe ID - handle cases where apiRecord.id might be undefined
    let safeId: number;
    if (apiRecord.id && typeof apiRecord.id === 'string') {
      // Try to convert UUID to number
      try {
        safeId = parseInt(apiRecord.id.replace(/-/g, '').substring(0, 8), 16);
      } catch (error) {
        console.warn('Failed to parse record id, generating fallback:', error);
        safeId = Math.floor(Math.random() * 1000000); // Fallback random ID
      }
    } else {
      // Use timestamp-based ID if no ID provided
      safeId = Math.floor(momentDate.getTime() / 1000);
    }

    // Safely format date and time
    let dateStr: string;
    let timeStr: string;

    try {
      // Server timestamps are UTC; render the calendar date in the viewer's
      // browser tz so a Taipei moment recorded at 00:30 doesn't show as the
      // previous day.
      const tz = browserTz();
      dateStr = formatYmdInTz(momentDate, tz);
      timeStr = momentDate.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz });
    } catch (error) {
      console.error('Error formatting date/time:', error);
      // Fallback to manual formatting
      const now = new Date();
      dateStr = formatYmdInTz(now, browserTz());
      timeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
    }

    return {
      id: safeId,
      apiId: typeof apiRecord.id === 'string' ? apiRecord.id : String(apiRecord.id ?? ''),
      date: dateStr,
      time: timeStr,
      mood: '💕', // Default mood
      notes: apiRecord.notes || '',
      timestamp: apiRecord.created_at || new Date().toISOString(),
      photo: apiRecord.photo_url || apiRecord.photo_id, // Handle both formats
      description: apiRecord.description || '',
      duration: apiRecord.duration || '',
      location: apiRecord.location || '',
      roleplayScript: apiRecord.roleplay_script || '',
      coinsEarned: apiRecord.coins_earned || 0,
      activityType: apiRecord.activity_type || 'intimate',
      recordedById: apiRecord.recorded_by?.id,
      recordedByNickname: apiRecord.recorded_by?.nickname,
      myResponse: apiRecord.my_response ?? null,
      partnerResponse: apiRecord.partner_response ?? null,
      myCheckin: apiRecord.my_checkin ?? null,
      partnerCheckin: apiRecord.partner_checkin ?? null,
    };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await apiClient.get('/health');
      return response.status === 200;
    } catch {
      return false;
    }
  }

  // Couples
  async createCouple(data: CreateCoupleRequest): Promise<CoupleResponse> {
    try {
      const payload: Record<string, unknown> = {};
      if (data.coupleName) payload.couple_name = data.coupleName;
      if (data.anniversaryDate) payload.anniversary_date = data.anniversaryDate;
      if (data.partnerEmail) payload.partnerEmail = data.partnerEmail;
      if (data.pairingCode) payload.pairing_code = data.pairingCode;

      const response = await apiClient.post('/couples', payload);
      return this.transformCoupleResponse(response.data.couple);
    } catch (error: unknown) {
      console.error('Failed to create couple:', error);
      this.throwApiError(error, tr('無法創建情侶關係', 'Couldn\'t create the couple'));
    }
  }

  async getCouple(): Promise<CoupleResponse> {
    try {
      const response = await apiClient.get('/couples');
      // Handle case where user has no couple relationship
      if (response.data.error_code === 'NO_COUPLE_RELATIONSHIP' || !response.data.couple) {
        return {
          id: '',
          coupleName: '',
          anniversaryDate: '',
          user1Id: '',
          user1Nickname: '',
          user2Id: '',
          user2Nickname: '',
          createdAt: '',
          isComplete: false,
          waitingForPartner: false,
          error_code: 'NO_COUPLE_RELATIONSHIP'
        };
      }
      return this.transformCoupleResponse(response.data.couple);
    } catch (error: unknown) {
      console.error('Failed to get couple:', error);
      this.throwApiError(error, tr('無法獲取情侶信息', 'Couldn\'t load couple details'));
    }
  }

  async generatePairingCode(): Promise<PairingCodeResponse> {
    try {
      const response = await apiClient.post('/couples/pairing-code');
      return {
        code: response.data.code,
        expiresAt: response.data.expires_at || response.data.expiresAt,
        token: response.data.token
      };
    } catch (error: unknown) {
      console.error('Failed to generate pairing code:', error);
      this.throwApiError(error, tr('無法生成配對碼', 'Couldn\'t create a pairing code'));
    }
  }

  // Email-based pairing invitation methods
  async sendPairingInvitation(data: SendPairingInvitationRequest): Promise<PairingInvitationResponse> {
    try {
      const response = await apiClient.post('/pairing-requests', {
        ...data,
        type: 'email'
      });
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to send pairing invitation:', error);
      this.throwApiError(error, tr('無法發送配對邀請', 'Couldn\'t send the pairing invitation'));
    }
  }

  async createPairingCodeInvite(): Promise<PairingInvitationResponse> {
    try {
      const response = await apiClient.post('/pairing-requests', { type: 'code' });
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to create pairing code invite:', error);
      this.throwApiError(error, tr('無法生成配對碼', 'Couldn\'t create a pairing code'));
    }
  }

  async acceptPairingInvitation(token: string): Promise<AcceptPairingInvitationResponse> {
    try {
      const response = await apiClient.post(`/pairing-requests/accept/${token}`);
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to accept pairing invitation:', error);
      this.throwApiError(error, tr('無法接受配對邀請', 'Couldn\'t accept the pairing invitation'));
    }
  }

  async acceptPairingCode(code: string): Promise<AcceptPairingInvitationResponse> {
    try {
      const response = await apiClient.post('/pairing-requests/accept-code', { code });
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to accept pairing code:', error);
      this.throwApiError(error, tr('無法接受配對邀請', 'Couldn\'t accept the pairing invitation'));
    }
  }

  async rejectPairingInvitation(token: string): Promise<{ success: boolean; message: string }> {
    try {
      const response = await apiClient.post(`/pairing-requests/reject/${token}`);
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to reject pairing invitation:', error);
      this.throwApiError(error, tr('無法拒絕配對邀請', 'Couldn\'t decline the pairing invitation'));
    }
  }

  async getPairingInvitation(token: string): Promise<{
    success: boolean;
    invitation: {
      senderNickname: string;
      recipientEmail: string;
      message: string;
      createdAt: string;
      expiresAt: string;
      status: string;
      isExpired: boolean;
      type?: string;
      shortCode?: string;
    };
  }> {
    try {
      const response = await apiClient.get(`/pairing-requests/${token}`);
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to get pairing invitation:', error);
      this.throwApiError(error, tr('無法獲取配對邀請詳情', 'Couldn\'t load the pairing invitation details'));
    }
  }

  /** The invites this user has sent, newest first. Rows come back snake_cased. */
  async getMyPairingInvitations(): Promise<PairingInvitationSummary[]> {
    try {
      const response = await apiClient.get('/pairing-requests/my-invitations');
      const rows = (response.data as { invitations?: unknown[] })?.invitations;
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          id: String(r.id ?? ''),
          token: r.token as string | undefined,
          recipientEmail: String(r.recipient_email ?? ''),
          status: (r.status as PairingInvitationSummary['status']) ?? 'pending',
          createdAt: String(r.created_at ?? ''),
          expiresAt: String(r.expires_at ?? ''),
          type: r.type as string | undefined,
          shortCode: r.short_code as string | undefined,
        };
      });
    } catch (error: unknown) {
      console.error('Failed to get my pairing invitations:', error);
      this.throwApiError(error, tr('無法獲取配對邀請狀態', 'Couldn\'t load the pairing invitation status'));
    }
  }

  async resendPairingInvitation(token: string): Promise<{ success: boolean; message: string }> {
    try {
      const response = await apiClient.post(`/pairing-requests/${token}/resend`);
      return response.data;
    } catch (error: unknown) {
      console.error('Failed to resend pairing invitation:', error);
      // Keep error_code intact — the banner branches on EMAIL_NOT_CONFIGURED
      // vs INVITATION_NOT_FOUND to tell the user what to do next.
      this.throwApiError(error, tr('重新寄送邀請失敗', 'Couldn\'t resend the invitation'));
    }
  }

  private transformCoupleResponse(data: unknown): CoupleResponse {
    const typedData = data as {
      id?: string;
      couple_name?: string;
      anniversary_date?: string;
      first_meet_date?: string;
      first_date?: string;
      first_kiss_date?: string;
      first_kiss_place?: string;
      first_intimacy_date?: string;
      first_intimacy_place?: string;
      user1_id?: string;
      user1_nickname?: string;
      user1_gender?: string;
      user1_timezone?: string;
      user2_id?: string;
      user2_nickname?: string;
      user2_gender?: string;
      user2_timezone?: string;
      primary_timezone?: string;
      created_at?: string;
      pairing_code?: string;
      pending_conflicts?: Record<string, { inviter: string; accepter: string }>;
    };

    return {
      id: typedData?.id || '',
      coupleName: typedData?.couple_name,
      anniversaryDate: typedData?.anniversary_date,
      firstMeetDate: typedData?.first_meet_date,
      firstDate: typedData?.first_date,
      user1Id: typedData?.user1_id,
      user1Nickname: typedData?.user1_nickname || '',
      user1Gender: typedData?.user1_gender,
      user1Timezone: typedData?.user1_timezone,
      user2Id: typedData?.user2_id,
      user2Nickname: typedData?.user2_nickname,
      user2Gender: typedData?.user2_gender,
      user2Timezone: typedData?.user2_timezone,
      primaryTimezone: typedData?.primary_timezone,
      firstKissDate: typedData?.first_kiss_date,
      firstKissPlace: typedData?.first_kiss_place,
      firstIntimacyDate: typedData?.first_intimacy_date,
      firstIntimacyPlace: typedData?.first_intimacy_place,
      createdAt: typedData?.created_at || new Date().toISOString(),
      pairingCode: typedData?.pairing_code,
      pendingConflicts: typedData?.pending_conflicts
    };
  }

  // Intimacy Requests
  async createIntimacyRequest(request: CreateIntimacyRequestRequest): Promise<IntimacyRequest> {
    try {
      // Map request types to server-accepted values. A few categories carry a
      // distinct meaning end-to-end (compliment / reconciliation / guidance / negotiation / date);
      // everything else (incl. scheduled) is stored as a generic intimate request.
      let requestType = request.requestType;
      if (!['compliment', 'reconciliation', 'guidance', 'negotiation', 'date'].includes(requestType)) {
        requestType = 'intimate';
      }

      const response = await apiClient.post('/intimacy-requests', {
        message: request.messageContent,
        request_type: requestType,
        roleplay_category: request.roleplayCategory,
        script_title: request.scriptTitle,
        script_scenario: clipText(request.scriptScenario, SCRIPT_SCENARIO_SEND_MAX),
        date_location: request.dateLocation?.trim() || undefined,
        date_theme: request.dateTheme?.trim() || undefined,
        scheduled_time: request.scheduledTime,
        alt_plan_ids: request.altPlanIds?.length ? request.altPlanIds : undefined,
      });
      return this.transformIntimacyRequest(response.data.intimacy_request || response.data);
    } catch (error: unknown) {
      console.error('Failed to create intimacy request:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法發送親密邀請', 'Couldn\'t send the intimacy invitation'));
    }
  }

  // Journey / Couple details
  async updateCoupleJourney(payload: {
    anniversary_date?: string;
    first_meet_date?: string;
    first_date?: string;
    first_kiss_date?: string;
    first_kiss_place?: string;
    first_intimacy_date?: string;
    first_intimacy_place?: string;
  }): Promise<void> {
    await apiClient.put('/couples/journey', payload);
  }

  // User gender management
  async updateUserGender(gender: 'male' | 'female' | 'other'): Promise<void> {
    try {
      await apiClient.put('/auth/user/gender', { gender });
    } catch (error: unknown) {
      console.error('Failed to update user gender:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新性別設定失敗', 'Couldn\'t update the gender setting'));
    }
  }

  // AI 諮商師 companion selection (onboarding picker + settings)
  async updateAiCompanion(companion: string): Promise<void> {
    try {
      await apiClient.put('/auth/user/ai-companion', { companion });
    } catch (error: unknown) {
      console.error('Failed to update AI companion:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新 AI 諮商師失敗，請稍後再試', 'Couldn\'t update the AI counselor. Please try again in a moment'));
    }
  }

  // --- LINE 通知整合 ---
  async getLineStatus(): Promise<{ configured: boolean; linked: boolean; notificationsEnabled: boolean }> {
    const res = await apiClient.get('/line/status');
    console.info('[LINE] status', res.data);
    return res.data;
  }

  async requestLineLinkCode(): Promise<{ code: string; ttlMinutes: number; addFriendUrl: string }> {
    try {
      const res = await apiClient.post('/line/link-code');
      console.info('[LINE] link code issued', { ttlMinutes: res.data.ttlMinutes });
      return res.data;
    } catch (error: unknown) {
      console.error('[LINE] link code failed', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法產生綁定碼，請稍後再試', 'Couldn\'t create a link code. Please try again in a moment'));
    }
  }

  async setLineNotifications(enabled: boolean): Promise<void> {
    await apiClient.put('/line/notifications', { enabled });
    console.info('[LINE] notifications toggled', { enabled });
  }

  async unlinkLine(): Promise<void> {
    await apiClient.post('/line/unlink');
    console.info('[LINE] unlinked');
  }

  // --- 手機推播 (Web Push) ---
  async getPushStatus(): Promise<PushStatus> {
    const res = await apiClient.get('/push/status');
    return {
      configured: !!res.data.configured,
      publicKey: res.data.publicKey || null,
      devices: Array.isArray(res.data.devices) ? res.data.devices : [],
    };
  }

  async subscribePush(subscription: PushSubscriptionJSON, platform: string): Promise<void> {
    await apiClient.post('/push/subscribe', { subscription, platform });
    console.info('[push] subscribed', { platform });
  }

  async unsubscribePush(target: { endpoint?: string; id?: string }): Promise<void> {
    await apiClient.post('/push/unsubscribe', target);
    console.info('[push] unsubscribed');
  }

  async sendTestPush(): Promise<{ sent: number }> {
    const res = await apiClient.post('/push/test');
    return { sent: res.data.sent || 0 };
  }

  async updateUserBirthDate(birthDate: string | null): Promise<void> {
    try {
      await apiClient.put('/auth/user/birth-date', { birth_date: birthDate });
    } catch (error: unknown) {
      console.error('Failed to update user birth date:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新生日失敗', 'Couldn\'t update your birthday'));
    }
  }

  async updateUserTimezone(timezone: string | null): Promise<void> {
    try {
      await apiClient.put('/auth/user/timezone', { timezone });
    } catch (error: unknown) {
      console.error('Failed to update user timezone:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新時區失敗', 'Couldn\'t update the time zone'));
    }
  }

  async updateCouplePrimaryTimezone(timezone: string | null): Promise<void> {
    try {
      await apiClient.put('/couples/primary-timezone', { primary_timezone: timezone });
    } catch (error: unknown) {
      console.error('Failed to update couple primary timezone:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新共用時區失敗', 'Couldn\'t update the shared time zone'));
    }
  }

  async updateEmailNotificationsEnabled(enabled: boolean): Promise<void> {
    try {
      await apiClient.put('/auth/user/email-notifications', {
        email_notifications_enabled: enabled,
      });
    } catch (error: unknown) {
      console.error('Failed to update email notifications pref:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新電子郵件通知設定失敗', 'Couldn\'t update email notification settings'));
    }
  }

  // Request a login-email change. The new address only takes effect after the
  // user clicks the confirmation link we email to it. Preserves error_code so
  // the UI can branch on the specific reason (bad password, taken, etc.).
  async changeUserEmail(newEmail: string, password: string): Promise<{ message: string }> {
    try {
      const response = await apiClient.put('/auth/user/email', {
        new_email: newEmail,
        password,
      });
      return { message: response.data?.message || tr('我們已寄出確認信到新的 Email，請點擊信中連結完成變更。', 'We\'ve sent a confirmation email to the new address. Click the link in it to complete the change.') };
    } catch (error: unknown) {
      console.error('Failed to change user email:', error);
      throw error;
    }
  }

  async updateShowAdultScripts(enabled: boolean): Promise<void> {
    try {
      await apiClient.put('/auth/user/show-adult-scripts', {
        show_adult_scripts: enabled,
      });
    } catch (error: unknown) {
      console.error('Failed to update show-adult-scripts pref:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法更新「顯示 18+ 劇本」，請稍後再試', 'Couldn\'t update “Show 18+ scripts”. Please try again in a moment'));
    }
  }

  async updatePublicShareNickname(enabled: boolean): Promise<void> {
    try {
      await apiClient.put('/auth/user/public-share-nickname', {
        public_share_show_nickname: enabled,
      });
    } catch (error: unknown) {
      console.error('Failed to update public-share nickname pref:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新公開分享設定失敗', 'Couldn\'t update public sharing settings'));
    }
  }

  async updateCycleTrackingEnabled(enabled: boolean): Promise<void> {
    try {
      await apiClient.put('/auth/user/cycle-tracking', {
        cycle_tracking_enabled: enabled,
      });
    } catch (error: unknown) {
      console.error('Failed to update cycle tracking pref:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('更新週期追蹤設定失敗', 'Couldn\'t update cycle tracking settings'));
    }
  }

  async getIntimacyRequests(status?: string): Promise<IntimacyRequest[]> {
    try {
      const params = status ? { status } : {};
      const response = await apiClient.get('/intimacy-requests', { params });
      return response.data.intimacy_requests?.map((item: unknown) => this.transformIntimacyRequest(item)) || [];
    } catch (error: unknown) {
      console.error('Failed to fetch intimacy requests:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法獲取親密邀請記錄', 'Couldn\'t load intimacy invitation history'));
    }
  }

  async getIntimacyRequestStats(): Promise<IntimacyRequestStatsResponse> {
    try {
      const response = await apiClient.get('/intimacy-requests/stats');
      const statistics = response.data.statistics || {};
      const nudge = response.data.nudge || {};

      return {
        statistics: {
          week: this.normalizePeriodStats(statistics.week),
          month: this.normalizePeriodStats(statistics.month)
        },
        nudge: {
          shouldNudge: Boolean(nudge.shouldNudge),
          reason: (nudge.reason ?? null) as IntimacyRequestNudgeReason,
          message: nudge.message ?? null,
        }
      };
    } catch (error: unknown) {
      console.error('Failed to fetch intimacy stats:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法獲取親密邀請統計', 'Couldn\'t load intimacy invitation stats'));
    }
  }

  async sendIntimacyNudgeEmail(): Promise<string> {
    try {
      const response = await apiClient.post('/intimacy-requests/stats/send-nudge');

      if (!response.data?.success) {
        const message = response.data?.message || tr('無法寄出貼心提醒', 'Couldn\'t send the caring reminder');
        throw new Error(message);
      }

      return response.data.message || tr('貼心提醒已寄出', 'Caring reminder sent');
    } catch (error: unknown) {
      console.error('Failed to send intimacy nudge email:', error);
      if (error instanceof Error && error.message) {
        throw error;
      }
      throw new Error((error as ApiErrorResponse)?.message || tr('無法寄出貼心提醒', 'Couldn\'t send the caring reminder'));
    }
  }

  async respondToIntimacyRequest(
    requestId: string,
    response: RespondToIntimacyRequestRequest
  ): Promise<IntimacyRequest> {
    try {
      const result = await apiClient.put(`/intimacy-requests/${requestId}/respond`, {
        response: response.accept ? 'accepted' : 'declined',
        response_message: response.responseMessage,
        alternative_type: response.alternativeType,
        alternative_content: response.alternativeContent,
        alternative_scheduled_time: response.alternativeScheduledTime,
      });
      return this.transformIntimacyRequest(result.data);
    } catch (error: unknown) {
      console.error('Failed to respond to intimacy request:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法回應親密邀請', 'Couldn\'t respond to the intimacy invitation'));
    }
  }

  // 替代方案協商: 願意一起討論 / 稍後再討論 / 暫時不想討論.
  async respondToNegotiation(
    requestId: string,
    response: NegotiationResponse,
    responseMessage?: string
  ): Promise<IntimacyRequest> {
    try {
      const result = await apiClient.put(`/intimacy-requests/${requestId}/respond`, {
        response,
        response_message: responseMessage,
      });
      return this.transformIntimacyRequest(result.data);
    } catch (error: unknown) {
      console.error('Failed to respond to negotiation invite:', error);
      this.throwApiError(error, tr('回覆沒有送出，請稍後再試', 'Your reply wasn\'t sent. Please try again in a moment'));
    }
  }

  async getAlternativePlans(): Promise<AlternativePlan[]> {
    try {
      const response = await apiClient.get('/intimacy-plans');
      return (response.data.plans || []).map((p: unknown) => this.transformAlternativePlan(p));
    } catch (error: unknown) {
      console.error('Failed to fetch alternative plans:', error);
      this.throwApiError(error, tr('無法載入替代方案，請稍後重新整理再試', 'Couldn\'t load your plans. Please refresh in a moment'));
    }
  }

  async createAlternativePlan(input: AlternativePlanInput): Promise<AlternativePlan> {
    try {
      const response = await apiClient.post('/intimacy-plans', {
        title: input.title,
        interaction: input.interaction,
        time_prep: input.timePrep,
        script_id: input.scriptId,
        script_title: input.scriptTitle,
        script_scenario: input.scriptScenario,
        request_id: input.requestId,
      });
      return this.transformAlternativePlan(response.data.plan);
    } catch (error: unknown) {
      console.error('Failed to create alternative plan:', error);
      this.throwApiError(error, tr('方案沒有送出，請稍後再試', 'The plan wasn\'t sent. Please try again in a moment'));
    }
  }

  async updateAlternativePlan(id: string, input: Partial<AlternativePlanInput>): Promise<AlternativePlan> {
    try {
      const response = await apiClient.put(`/intimacy-plans/${id}`, {
        title: input.title,
        interaction: input.interaction,
        time_prep: input.timePrep,
        script_id: input.scriptId,
        script_title: input.scriptTitle,
        script_scenario: input.scriptScenario,
      });
      return this.transformAlternativePlan(response.data.plan);
    } catch (error: unknown) {
      console.error('Failed to update alternative plan:', error);
      this.throwApiError(error, tr('方案沒有更新，請稍後再試', 'The plan wasn\'t updated. Please try again in a moment'));
    }
  }

  async getAlternativePlanSamples(): Promise<AlternativePlanSampleData[]> {
    const response = await apiClient.get('/intimacy-plans/samples');
    return (response.data.samples || []).map((d: Record<string, unknown>) => ({
      id: String(d.id || ''),
      title: String(d.sample_title || ''),
      interaction: typeof d.interaction === 'string' ? d.interaction : null,
      timePrep: typeof d.time_prep === 'string' ? d.time_prep : null,
      scriptId: typeof d.script_id === 'string' ? d.script_id : null,
      scriptTitle: typeof d.script_title === 'string' ? d.script_title : null,
    }));
  }

  async approveAlternativePlan(id: string, revision: number): Promise<AlternativePlan> {
    try {
      const response = await apiClient.post(`/intimacy-plans/${id}/approve`, { revision });
      return this.transformAlternativePlan(response.data.plan);
    } catch (error: unknown) {
      console.error('Failed to approve alternative plan:', error);
      this.throwApiError(error, tr('認可沒有送出，請稍後再試', 'Your approval wasn\'t sent. Please try again in a moment'));
    }
  }

  async setAlternativePlanActive(id: string, active: boolean): Promise<AlternativePlan> {
    try {
      const response = await apiClient.post(`/intimacy-plans/${id}/${active ? 'reactivate' : 'disable'}`);
      return this.transformAlternativePlan(response.data.plan);
    } catch (error: unknown) {
      console.error('Failed to change alternative plan state:', error);
      this.throwApiError(error, active
        ? tr('重新啟用沒有成功，請稍後再試', 'Couldn\'t reactivate the plan. Please try again in a moment')
        : tr('停用沒有成功，請稍後再試', 'Couldn\'t pause the plan. Please try again in a moment'));
    }
  }

  async getIntimacyTemplates(): Promise<IntimacyTemplate[]> {
    try {
      const response = await apiClient.get('/intimacy-requests/intimacy-templates');
      return response.data.templates?.map((item: unknown) => this.transformIntimacyTemplate(item)) || [];
    } catch (error: unknown) {
      console.error('Failed to fetch intimacy templates:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法獲取親密邀請模板', 'Couldn\'t load intimacy invitation templates'));
    }
  }

  async getIntimacyTemplatesByCategory(category: string): Promise<IntimacyTemplate[]> {
    try {
      const response = await apiClient.get(`/intimacy-requests/intimacy-templates/${category}`);
      return response.data.templates?.map((item: unknown) => this.transformIntimacyTemplate(item)) || [];
    } catch (error: unknown) {
      console.error('Failed to fetch intimacy templates by category:', error);
      // Re-throw the error from the interceptor without modification to preserve auth error handling
      throw error;
    }
  }

  // Ask the AI to summarize a roleplay script and produce 5 escalating opening
  // invitation messages. 429 (AI_DAILY_LIMIT_REACHED) is surfaced by the shared
  // response interceptor as a billing:limit-reached event — let it propagate.
  async generateRoleplayMessages(input: GenerateRoleplayMessagesInput): Promise<RoleplayMessagesResult> {
    try {
      const response = await apiClient.post('/intimacy-requests/script-messages', {
        scriptId: input.scriptId,
        scriptTitle: input.scriptTitle,
        scriptScenario: clipText(input.scriptScenario, SCRIPT_SCENARIO_SEND_MAX),
        // The AI only needs the setup — and marketplace scripts can run to
        // 150k chars, far past what this endpoint accepts.
        scriptBody: clipText(input.scriptBody, SCRIPT_BODY_SEND_MAX),
        category: input.category,
        regenerate: input.regenerate,
        scriptSource: input.scriptSource,
      }, { timeout: AI_TIMEOUT });
      return {
        summary: response.data.summary || '',
        messages: (response.data.messages || []) as RoleplayMessageSuggestion[],
        cached: !!response.data.cached,
      };
    } catch (error: unknown) {
      console.error('Failed to generate roleplay messages:', error);
      // Preserve error_code/message from the interceptor so the UI can branch.
      throw error;
    }
  }

  // Thumb up/down (+ optional text) on a generated roleplay message. Best-effort
  // analytics — callers fire-and-forget; failures never block the user.
  async submitRoleplayMessageFeedback(input: RoleplayMessageFeedbackInput): Promise<void> {
    try {
      await apiClient.post('/intimacy-requests/script-messages/feedback', input);
    } catch (error: unknown) {
      console.error('Failed to submit roleplay message feedback:', error);
    }
  }

  // Thumb up/down (+ optional text) on an AI-generated response (情緒翻譯 /
  // AI 諮商師). Best-effort analytics — callers fire-and-forget; failures never
  // block the user.
  async submitAiResponseFeedback(input: AiResponseFeedbackInput): Promise<void> {
    try {
      await apiClient.post('/ai-feedback', input);
    } catch (error: unknown) {
      console.error('Failed to submit AI response feedback:', error);
    }
  }

  // Generate three neutral, face-saving reconciliation openers for the chosen
  // intensity, optionally grounded in a past event. 429 (AI_DAILY_LIMIT_REACHED)
  // propagates via the shared interceptor; error_code is preserved for the UI.
  async generateReconciliationOpeners(
    intensity: ReconciliationIntensity,
    eventId?: string | null,
  ): Promise<ReconciliationOpener[]> {
    try {
      const response = await apiClient.post('/intimacy-requests/reconciliation-openers', {
        intensity,
        eventId: eventId || undefined,
      });
      return (response.data.openers || []) as ReconciliationOpener[];
    } catch (error: unknown) {
      console.error('Failed to generate reconciliation openers:', error);
      // Preserve error_code/message from the interceptor so the UI can branch.
      throw error;
    }
  }

  // 今天你還喜歡他什麼？ — the couple's AI-generated question pool, cached
  // server-side so it's generated once and then served for free.
  //   • regenerate=false (default): fetch the cached pool — never spends a token.
  //   • regenerate=true: spend one AI credit to add a fresh batch; `avoid` lists
  //     questions already shown so the model changes angle.
  // Returns the full pool plus just the questions added this call. AI_TIMEOUT
  // because LLM calls routinely run past the 15s default (see CLAUDE.md).
  async getAppreciationQuestions(
    avoid: string[] = [],
    regenerate = false,
  ): Promise<{ questions: string[]; added: string[] }> {
    try {
      const response = await apiClient.post(
        '/love-moments/appreciation-questions',
        { avoid: avoid.slice(0, 40), regenerate },
        // Only the LLM path is slow; the cache-read path returns instantly, so
        // the longer timeout is harmless there and needed when regenerating.
        { timeout: AI_TIMEOUT },
      );
      return {
        questions: (response.data.questions || []) as string[],
        added: (response.data.added || []) as string[],
      };
    } catch (error: unknown) {
      console.error('Failed to get appreciation questions:', error);
      // Preserve error_code/message from the interceptor so the UI can branch.
      throw error;
    }
  }

  // ── 我們的故事 (journey) — the couple's shared, persisted story timeline ──────
  async getJourney(): Promise<JourneyData> {
    const response = await apiClient.get('/journey');
    return {
      added: (response.data.added || []) as JourneyStoryMilestone[],
      enrich: (response.data.enrich || {}) as Record<string, JourneyMilestoneExtras>,
    };
  }

  async createJourneyMilestone(input: JourneyMilestoneInput): Promise<JourneyStoryMilestone> {
    const response = await apiClient.post('/journey', input);
    return response.data.milestone as JourneyStoryMilestone;
  }

  async updateJourneyMilestone(id: string, input: JourneyMilestoneInput): Promise<JourneyStoryMilestone> {
    const response = await apiClient.put(`/journey/${id}`, input);
    return response.data.milestone as JourneyStoryMilestone;
  }

  async deleteJourneyMilestone(id: string): Promise<void> {
    await apiClient.delete(`/journey/${id}`);
  }

  // Upsert (or clear, when all-empty) the photo + reflections on a preset base
  // milestone, keyed by its client id.
  async upsertJourneyEnrich(
    baseRef: string,
    extras: { photo?: string | null; likedThen?: string | null; realizeNow?: string | null },
  ): Promise<JourneyMilestoneExtras> {
    const response = await apiClient.put(`/journey/enrich/${encodeURIComponent(baseRef)}`, extras);
    return (response.data.enrich || {}) as JourneyMilestoneExtras;
  }

  // Fetch three platform-voiced「溫柔提醒」options for the given gap (days since
  // last intimacy). Twogether authors the copy from a curated tone catalog;
  // results are cached server-side per couple+day, and regenerate reshuffles.
  async generateIntimacyNudges(days: number, regenerate = false): Promise<NudgeSuggestion[]> {
    try {
      const response = await apiClient.post('/intimacy-requests/nudge-suggestions', {
        days,
        regenerate: regenerate || undefined,
      });
      return (response.data.suggestions || []) as NudgeSuggestion[];
    } catch (error: unknown) {
      console.error('Failed to generate intimacy nudges:', error);
      throw error;
    }
  }

  // Deliver a chosen「溫柔提醒」line to the partner (in-app 邀請紀錄 + 貼心提醒 email).
  // Returns the success message to surface to the sender.
  async sendIntimacyNudgeMessage(message: string, days: number | null): Promise<string> {
    try {
      const response = await apiClient.post('/intimacy-requests/send-nudge-message', {
        message,
        days: days ?? undefined,
      });
      if (!response.data?.success) {
        throw new Error(response.data?.message || tr('無法送出提醒', 'Couldn\'t send the reminder'));
      }
      return response.data.message || tr('已把溫柔提醒送給TA了 💗', 'Your gentle reminder was sent to them 💗');
    } catch (error: unknown) {
      console.error('Failed to send intimacy nudge message:', error);
      if (error instanceof Error && error.message) throw error;
      throw new Error((error as ApiErrorResponse)?.message || tr('無法送出提醒', 'Couldn\'t send the reminder'));
    }
  }

  async getAlternativeIntimacyOptions(): Promise<AlternativeIntimacyOptionsGrouped> {
    try {
      const response = await apiClient.get('/intimacy-requests/alternative-intimacy-options');
      return {
        physical: response.data.physical?.map((item: unknown) => this.transformAlternativeOption(item)) || [],
        emotional: response.data.emotional?.map((item: unknown) => this.transformAlternativeOption(item)) || [],
        playful: response.data.playful?.map((item: unknown) => this.transformAlternativeOption(item)) || [],
        companionship: response.data.companionship?.map((item: unknown) => this.transformAlternativeOption(item)) || [],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch alternative intimacy options:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法獲取替代親密選項', 'Couldn\'t load alternative intimacy options'));
    }
  }

  // Notifications
  async getNotifications(params?: { notificationType?: string; isRead?: boolean }): Promise<Notification[]> {
    try {
      const queryParams = {
        notification_type: params?.notificationType,
        is_read: params?.isRead,
      };
      const response = await apiClient.get('/intimacy-requests/notifications', { params: queryParams });
      return response.data.notifications?.map((item: unknown) => this.transformNotification(item)) || [];
    } catch (error: unknown) {
      console.error('Failed to fetch notifications:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法獲取通知', 'Couldn\'t load notifications'));
    }
  }

  async markNotificationsRead(notificationIds: string[]): Promise<void> {
    try {
      await apiClient.put('/intimacy-requests/notifications/mark-read', {
        notification_ids: notificationIds,
      });
    } catch (error: unknown) {
      console.error('Failed to mark notifications as read:', error);
      throw new Error((error as ApiErrorResponse)?.message || tr('無法標記通知為已讀', 'Couldn\'t mark notifications as read'));
    }
  }

  async getUnreadNotificationCount(): Promise<number> {
    try {
      const response = await apiClient.get('/intimacy-requests/notifications/unread-count');
      return response.data.unread_count || 0;
    } catch (error: unknown) {
      console.error('Failed to fetch unread notification count:', error);
      return 0;
    }
  }

  // User feedback / 用戶心得
  // Public feature flags — admin-controlled on/off bits for gated UI. Reads the
  // unauthenticated endpoint; on any failure returns {} so callers fall back to
  // each flag's default (off) rather than breaking the page.
  async getFeatureFlags(): Promise<Record<string, boolean>> {
    try {
      const response = await apiClient.get('/feature-flags');
      const flags = response.data?.flags;
      return flags && typeof flags === 'object' ? flags : {};
    } catch (error: unknown) {
      console.error('Failed to fetch feature flags:', error);
      return {};
    }
  }

  async getApprovedFeedback(): Promise<
    Array<{ id: string; name: string; rating: number; content: string }>
  > {
    try {
      const response = await apiClient.get('/feedback/approved');
      return response.data?.reviews || [];
    } catch (error: unknown) {
      console.error('Failed to fetch approved feedback:', error);
      return [];
    }
  }

  async getMyFeedback(): Promise<
    Array<{ id: string; name: string; rating: number; content: string; status: string }>
  > {
    try {
      const response = await apiClient.get('/feedback/mine');
      return response.data?.feedback || [];
    } catch (error: unknown) {
      console.error('Failed to fetch my feedback:', error);
      return [];
    }
  }

  async submitFeedback(input: {
    rating: number;
    body: string;
    displayName?: string;
  }): Promise<{ success: boolean; message: string }> {
    const response = await apiClient.post('/feedback', input);
    return response.data;
  }

  // Assessments (愛的語言 love languages, future: MBTI / 星座)
  async getAssessments(): Promise<
    Array<{ type: string; result: string; scores: Record<string, number>; updatedAt: string }>
  > {
    try {
      const response = await apiClient.get('/assessments');
      return response.data?.assessments || [];
    } catch (error: unknown) {
      console.error('Failed to fetch assessments:', error);
      return [];
    }
  }

  async getPartnerAssessments(): Promise<{
    partner: { nickname: string } | null;
    assessments: Array<{ type: string; result: string; updatedAt: string }>;
  }> {
    try {
      const response = await apiClient.get('/assessments/partner');
      return {
        partner: response.data?.partner ?? null,
        assessments: response.data?.assessments || [],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch partner assessments:', error);
      return { partner: null, assessments: [] };
    }
  }

  async saveAssessment(
    type: string,
    result: string,
    scores: Record<string, number>
  ): Promise<{ type: string; result: string; scores: Record<string, number>; updatedAt: string }> {
    try {
      const response = await apiClient.put(`/assessments/${type}`, { result, scores });
      return response.data.assessment;
    } catch (error: unknown) {
      console.error('Failed to save assessment:', error);
      this.throwApiError(error, tr('儲存測驗結果失敗，請稍後再試', 'Couldn\'t save the quiz result. Please try again in a moment'));
    }
  }

  // 愛的行動 wishlist (custom items each partner proposes for themselves).
  async getLoveWishes(): Promise<{ mine: LoveWish[]; partner: LoveWish[] }> {
    try {
      const response = await apiClient.get('/assessments/love-wishes');
      return { mine: response.data?.mine || [], partner: response.data?.partner || [] };
    } catch (error: unknown) {
      console.error('Failed to fetch love wishes:', error);
      return { mine: [], partner: [] };
    }
  }

  async addLoveWish(content: string): Promise<LoveWish> {
    try {
      const response = await apiClient.post('/assessments/love-wishes', { content });
      return response.data.wish;
    } catch (error: unknown) {
      console.error('Failed to add love wish:', error);
      this.throwApiError(error, tr('新增失敗，請稍後再試', 'Couldn\'t add. Please try again in a moment'));
    }
  }

  async deleteLoveWish(id: string): Promise<void> {
    try {
      await apiClient.delete(`/assessments/love-wishes/${id}`);
    } catch (error: unknown) {
      console.error('Failed to delete love wish:', error);
      this.throwApiError(error, tr('刪除失敗，請稍後再試', 'Couldn\'t delete. Please try again in a moment'));
    }
  }

  // Relationship cultivation ("關係之屋") dashboard + check-ins.
  async getRelationshipSummary(): Promise<RelationshipSummary> {
    try {
      const response = await apiClient.get('/relationship/summary');
      return response.data as RelationshipSummary;
    } catch (error: unknown) {
      console.error('Failed to fetch relationship summary:', error);
      return { paired: false };
    }
  }

  async submitCheckin(input: { trust: number; commitment: number; connection: number; note?: string }): Promise<void> {
    try {
      await apiClient.post('/relationship/checkin', input);
    } catch (error: unknown) {
      console.error('Failed to submit check-in:', error);
      this.throwApiError(error, tr('儲存關係檢視失敗，請稍後再試', 'Couldn\'t save the relationship check. Please try again in a moment'));
    }
  }

  async getCheckins(): Promise<RelationshipCheckin[]> {
    try {
      const response = await apiClient.get('/relationship/checkins');
      return (response.data?.checkins || []) as RelationshipCheckin[];
    } catch (error: unknown) {
      console.error('Failed to fetch check-ins:', error);
      return [];
    }
  }

  async getGoodwillBreakdown(): Promise<{ positive: GoodwillGroup[]; negative: GoodwillGroup[] }> {
    try {
      const response = await apiClient.get('/relationship/goodwill');
      return { positive: response.data?.positive || [], negative: response.data?.negative || [] };
    } catch (error: unknown) {
      console.error('Failed to fetch goodwill breakdown:', error);
      return { positive: [], negative: [] };
    }
  }

  // Custom Scripts API
  // Extract the most specific server-side error message from an axios failure.
  // Validation errors come back as { errors: [{ path, msg }] } — surfacing
  // errors[0].msg tells the user exactly which field was rejected (e.g.
  // "劇本內容必須在1-150000個字符之間") instead of a generic "驗證失敗".
  private extractScriptError(error: unknown, fallback: string): Error {
    const err = error as {
      message?: string;
      error_code?: string;
      status?: number;
      data?: { errors?: Array<{ msg?: string }>; message?: string };
      response?: { data?: { errors?: Array<{ msg?: string }>; message?: string } };
    };
    // The response interceptor has already unwrapped the body onto `err.data`
    // (plus a human message + error_code); only a path that bypasses the
    // interceptor would still carry the raw axios `err.response.data` shape, so
    // try both. Previously this read only `err.response.data` and so threw away
    // the interceptor's specific message AND error_code — turning a clear
    // "免費方案最多建立 N 個自訂劇本" cap message into a generic "無法建立劇本".
    const data = err?.data ?? err?.response?.data;
    const fieldMsg = data?.errors?.[0]?.msg;
    const message = fieldMsg || err?.message || data?.message || fallback;
    const result = new Error(message) as Error & { error_code?: string; status?: number };
    if (err?.error_code) result.error_code = err.error_code;
    if (err?.status) result.status = err.status;
    return result;
  }

  async getCustomScripts(): Promise<unknown[]> {
    try {
      const response = await apiClient.get('/custom-scripts');
      return response.data.custom_scripts || [];
    } catch (error) {
      console.error('Failed to fetch custom scripts:', error);
      throw error;
    }
  }

  // Premium: AI identifies speakers + genders in pasted script content so the
  // upload modal can pre-fill the 角色對應 panel. Throws with the backend's
  // specific message + error_code (AI_ROLE_PARSE_PREMIUM_ONLY for free tier).
  async aiParseScriptRoles(content: string): Promise<Array<{ name: string; gender: 'male' | 'female' | 'unknown' }>> {
    try {
      const response = await apiClient.post('/custom-scripts/ai-parse-roles', { content });
      return response.data.roles || [];
    } catch (error) {
      console.error('Failed to AI-parse script roles:', error);
      throw this.extractScriptError(error, tr('AI 角色辨識暫時無法使用，請稍後再試', 'AI character detection isn\'t available right now. Please try again in a moment'));
    }
  }

  // Fetch the plain-text content of a public Google Doc (server-side proxy).
  // Throws with the backend's specific message + error_code (GDOC_NOT_PUBLIC,
  // GDOC_TOO_LONG, …) so the upload modal can show exactly what to fix.
  async importGoogleDoc(url: string): Promise<{ content: string; suggestedTitle?: string }> {
    try {
      const response = await apiClient.post('/custom-scripts/import-gdoc', { url });
      return { content: response.data.content, suggestedTitle: response.data.suggestedTitle };
    } catch (error) {
      console.error('Failed to import Google Doc:', error);
      throw this.extractScriptError(error, tr('無法匯入 Google 文件，請稍後再試', 'Couldn\'t import the Google Doc. Please try again in a moment'));
    }
  }

  async createCustomScript(script: {
    title: string;
    category: 'romantic' | 'adventurous' | 'school' | 'bold';
    scenario: string;
    location?: string;
    productCode?: string;
    trailerUrl?: string;
    content: string;
    tags?: string[];
    duration?: string;
    photos?: File[];
    isPublic?: boolean;
  }): Promise<unknown> {
    try {
      // Multipart path when any photos are attached; the first is the cover.
      if (script.photos && script.photos.length > 0) {
        const fd = new FormData();
        fd.append('title', script.title);
        fd.append('category', script.category);
        fd.append('scenario', script.scenario);
        if (script.location !== undefined) fd.append('location', script.location);
        if (script.productCode !== undefined) fd.append('productCode', script.productCode);
        if (script.trailerUrl !== undefined) fd.append('trailerUrl', script.trailerUrl);
        fd.append('content', script.content);
        fd.append('duration', script.duration ?? tr('15-30分鐘', '15–30 min'));
        fd.append('tags', JSON.stringify(script.tags ?? []));
        for (const p of script.photos) fd.append('photos', p);
        if (script.isPublic !== undefined) fd.append('isPublic', String(script.isPublic));
        const response = await apiClient.post('/custom-scripts', fd, {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: uploadTimeoutFor(script.photos),
        });
        return response.data.custom_script;
      }
      // No files → plain JSON. An empty/undefined `photos` serializes harmlessly
      // (the server only reads photos from multipart) so no need to strip it.
      const response = await apiClient.post('/custom-scripts', script);
      return response.data.custom_script;
    } catch (error) {
      console.error('Failed to create custom script:', error);
      throw this.extractScriptError(error, tr('無法建立劇本', 'Couldn\'t create the script'));
    }
  }

  async updateCustomScript(id: string, updates: {
    title?: string;
    category?: 'romantic' | 'adventurous' | 'school' | 'bold';
    scenario?: string;
    location?: string;
    productCode?: string;
    trailerUrl?: string;
    content?: string;
    tags?: string[];
    duration?: string;
    photos?: File[];
    // URLs of existing photos to keep, in order. Presence of this field (even
    // empty) tells the server to rebuild the photo set; absence leaves it as-is.
    existingPhotos?: string[];
    isPublic?: boolean;
  }): Promise<unknown> {
    try {
      const hasPhotoChange =
        (updates.photos && updates.photos.length > 0) || updates.existingPhotos !== undefined;
      // Multipart path when the photo series changed — mirrors createCustomScript.
      if (hasPhotoChange) {
        const fd = new FormData();
        if (updates.title !== undefined) fd.append('title', updates.title);
        if (updates.category !== undefined) fd.append('category', updates.category);
        if (updates.scenario !== undefined) fd.append('scenario', updates.scenario);
        if (updates.location !== undefined) fd.append('location', updates.location);
        if (updates.productCode !== undefined) fd.append('productCode', updates.productCode);
        if (updates.trailerUrl !== undefined) fd.append('trailerUrl', updates.trailerUrl);
        if (updates.content !== undefined) fd.append('content', updates.content);
        if (updates.duration !== undefined) fd.append('duration', updates.duration);
        if (updates.tags !== undefined) fd.append('tags', JSON.stringify(updates.tags));
        if (updates.isPublic !== undefined) fd.append('isPublic', String(updates.isPublic));
        if (updates.existingPhotos !== undefined) {
          fd.append('existingPhotos', JSON.stringify(updates.existingPhotos));
        }
        for (const p of updates.photos ?? []) fd.append('photos', p);
        const response = await apiClient.put(`/custom-scripts/${id}`, fd, {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: uploadTimeoutFor(updates.photos ?? []),
        });
        return response.data.custom_script;
      }
      // Metadata-only edit → plain JSON. photos is empty and existingPhotos is
      // undefined here (otherwise hasPhotoChange routed to multipart above), so
      // sending `updates` as-is leaves the photo series untouched server-side.
      const response = await apiClient.put(`/custom-scripts/${id}`, updates);
      return response.data.custom_script;
    } catch (error) {
      console.error('Failed to update custom script:', error);
      throw this.extractScriptError(error, tr('無法更新劇本', 'Couldn\'t update the script'));
    }
  }

  async deleteCustomScript(id: string): Promise<void> {
    try {
      await apiClient.delete(`/custom-scripts/${id}`);
    } catch (error) {
      console.error('Failed to delete custom script:', error);
      throw error;
    }
  }

  // Email a custom script to the paired partner to spark their interest. The
  // backend resolves the partner and returns a clear message for each outcome
  // (shared / unpaired / opted out), so surface response.message either way.
  async shareCustomScript(id: string): Promise<{ success: boolean; message: string }> {
    const response = await apiClient.post(`/custom-scripts/${id}/share`, {});
    return response.data;
  }

  // Script Favorites API — couple-scoped list of favorited script ids
  // (both built-in default ids and custom UUIDs).
  async getScriptFavorites(): Promise<string[]> {
    try {
      const response = await apiClient.get('/script-favorites');
      return response.data.favorites || [];
    } catch (error) {
      console.error('Failed to fetch script favorites:', error);
      throw error;
    }
  }

  async addScriptFavorite(scriptId: string): Promise<void> {
    try {
      await apiClient.post('/script-favorites', { scriptId });
    } catch (error) {
      console.error('Failed to add script favorite:', error);
      throw error;
    }
  }

  async removeScriptFavorite(scriptId: string): Promise<void> {
    try {
      await apiClient.delete(`/script-favorites/${encodeURIComponent(scriptId)}`);
    } catch (error) {
      console.error('Failed to remove script favorite:', error);
      throw error;
    }
  }

  // Marketplace API — public custom-scripts with ratings/reviews/reports
  async getMarketplaceScripts(params: {
    sort?: 'rating' | 'recent' | 'popular';
    category?: 'romantic' | 'adventurous' | 'school' | 'bold';
    location?: string;
    q?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<MarketplaceScript[]> {
    try {
      const response = await apiClient.get('/marketplace/scripts', { params });
      return (response.data.scripts || []) as MarketplaceScript[];
    } catch (error) {
      console.error('Failed to fetch marketplace scripts:', error);
      throw error;
    }
  }

  async getMarketplaceScript(id: string): Promise<MarketplaceScriptDetail> {
    try {
      const response = await apiClient.get(`/marketplace/scripts/${id}`);
      return response.data.script as MarketplaceScriptDetail;
    } catch (error) {
      console.error('Failed to fetch marketplace script:', error);
      throw error;
    }
  }

  async getScriptRatings(id: string, params: { limit?: number; offset?: number } = {}): Promise<ScriptRatingEntry[]> {
    try {
      const response = await apiClient.get(`/marketplace/scripts/${id}/ratings`, { params });
      return (response.data.ratings || []) as ScriptRatingEntry[];
    } catch (error) {
      console.error('Failed to fetch script ratings:', error);
      throw error;
    }
  }

  async rateScript(id: string, stars: number, reviewText?: string): Promise<void> {
    try {
      await apiClient.post(`/marketplace/scripts/${id}/rate`, { stars, reviewText });
    } catch (error) {
      console.error('Failed to submit rating:', error);
      throw this.extractScriptError(error, tr('無法送出評分', 'Couldn\'t submit the rating'));
    }
  }

  async deleteScriptRating(id: string): Promise<void> {
    try {
      await apiClient.delete(`/marketplace/scripts/${id}/rate`);
    } catch (error) {
      console.error('Failed to delete rating:', error);
      throw error;
    }
  }

  async reportScript(id: string, reason: ScriptReportReason, detail?: string): Promise<void> {
    try {
      await apiClient.post(`/marketplace/scripts/${id}/report`, { reason, detail });
    } catch (error) {
      console.error('Failed to submit report:', error);
      throw this.extractScriptError(error, tr('無法送出檢舉', 'Couldn\'t send the report'));
    }
  }

  async getFavoritedMarketplaceScripts(): Promise<MarketplaceScript[]> {
    try {
      const response = await apiClient.get('/marketplace/my-favorites');
      return (response.data.scripts || []) as MarketplaceScript[];
    } catch (error) {
      console.error('Failed to fetch favorited marketplace scripts:', error);
      throw error;
    }
  }

  // Wall API — couple-shared notes/moods with threaded replies
  async getWallPosts(): Promise<WallPost[]> {
    try {
      const response = await apiClient.get('/wall');
      return (response.data.wall_posts || []) as WallPost[];
    } catch (error) {
      console.error('Failed to fetch wall posts:', error);
      throw error;
    }
  }

  // Custom (non-preset) mood tags the couple has used before, for the composer's
  // "remembered tags" chips. Non-fatal: returns [] on error.
  async getWallCustomMoodTags(): Promise<string[]> {
    try {
      const response = await apiClient.get('/wall/mood-tags');
      return (response.data.tags || []) as string[];
    } catch (error) {
      console.error('Failed to fetch wall mood tags:', error);
      return [];
    }
  }

  // Report partner posts the viewer has actually scrolled past. Non-fatal by
  // design: a read receipt that fails is not worth a toast, and the next flush
  // (or the next visit) reports the same ids again.
  async markWallPostsRead(postIds: string[]): Promise<number> {
    if (!postIds.length) return 0;
    try {
      const response = await apiClient.post('/wall/read', { post_ids: postIds });
      return Number(response.data?.marked || 0);
    } catch (error) {
      console.error('Failed to mark wall posts read:', error);
      return 0;
    }
  }

  // Set (or clear, with null) the viewer's one-tap 心意回應 on a partner's post.
  // Throws so the caller can roll back its optimistic state and surface the
  // server's specific message — the interceptor preserves error_code.
  async setWallPostReaction(
    postId: string,
    reaction: WallReactionKey | null
  ): Promise<{ my_reaction: WallReactionKey | null; partner_reaction: { reaction: WallReactionKey; created_at: string } | null }> {
    const response = await apiClient.put(`/wall/${postId}/reaction`, { reaction });
    return {
      my_reaction: (response.data?.my_reaction ?? null) as WallReactionKey | null,
      partner_reaction: response.data?.partner_reaction ?? null,
    };
  }

  async createWallPost(input: CreateWallPostInput, options?: UploadProgressOptions): Promise<WallPost> {
    try {
      // Multipart path when photos/videos are attached; mirrors createCustomScript.
      if (input.media && input.media.length > 0) {
        const fd = new FormData();
        fd.append('content', input.content);
        if (input.mood_tag) fd.append('mood_tag', input.mood_tag);
        if (input.category) fd.append('category', input.category);
        if (input.is_private !== undefined) fd.append('is_private', String(input.is_private));
        for (const file of input.media) fd.append('media', file);
        const response = await apiClient.post('/wall', fd, {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: uploadTimeoutFor(input.media),
          signal: options?.signal,
          onUploadProgress: options?.onUploadProgress
            ? (evt) => options.onUploadProgress!(evt.total ? Math.round((evt.loaded / evt.total) * 100) : 0)
            : undefined,
        });
        return response.data.wall_post as WallPost;
      }
      // No files → plain JSON.
      const { media: _media, ...body } = input;
      void _media;
      const response = await apiClient.post('/wall', body, { signal: options?.signal });
      return response.data.wall_post as WallPost;
    } catch (error) {
      if ((error as { error_code?: string })?.error_code !== 'CANCELED') {
        console.error('Failed to create wall post:', error);
      }
      throw error;
    }
  }

  async updateWallPost(
    id: string,
    updates: UpdateWallPostInput,
    options?: UploadProgressOptions
  ): Promise<WallPost> {
    try {
      const mediaChanged =
        (updates.media && updates.media.length > 0) || updates.existingMedia !== undefined;
      // Multipart path when the media set changed; mirrors updateCustomScript.
      if (mediaChanged) {
        const fd = new FormData();
        if (updates.content !== undefined) fd.append('content', updates.content);
        if (updates.mood_tag !== undefined) fd.append('mood_tag', updates.mood_tag ?? '');
        if (updates.category !== undefined) fd.append('category', updates.category);
        if (updates.is_private !== undefined) fd.append('is_private', String(updates.is_private));
        if (updates.existingMedia !== undefined) {
          fd.append('existingMedia', JSON.stringify(updates.existingMedia));
        }
        for (const file of updates.media ?? []) fd.append('media', file);
        const response = await apiClient.put(`/wall/${id}`, fd, {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: uploadTimeoutFor(updates.media ?? []),
          signal: options?.signal,
          onUploadProgress: options?.onUploadProgress
            ? (evt) => options.onUploadProgress!(evt.total ? Math.round((evt.loaded / evt.total) * 100) : 0)
            : undefined,
        });
        return response.data.wall_post as WallPost;
      }
      // No media change → plain JSON.
      const { media: _media, existingMedia: _existingMedia, ...body } = updates;
      void _media;
      void _existingMedia;
      const response = await apiClient.put(`/wall/${id}`, body, { signal: options?.signal });
      return response.data.wall_post as WallPost;
    } catch (error) {
      if ((error as { error_code?: string })?.error_code !== 'CANCELED') {
        console.error('Failed to update wall post:', error);
      }
      throw error;
    }
  }

  async deleteWallPost(id: string): Promise<void> {
    try {
      await apiClient.delete(`/wall/${id}`);
    } catch (error) {
      console.error('Failed to delete wall post:', error);
      throw error;
    }
  }

  async getWallPostReplies(postId: string): Promise<WallReply[]> {
    try {
      const response = await apiClient.get(`/wall/${postId}/replies`);
      return (response.data.replies || []) as WallReply[];
    } catch (error) {
      console.error('Failed to fetch wall replies:', error);
      throw error;
    }
  }

  async createWallPostReply(postId: string, content: string): Promise<WallReply> {
    try {
      const response = await apiClient.post(`/wall/${postId}/replies`, { content });
      return response.data.reply as WallReply;
    } catch (error) {
      console.error('Failed to create wall reply:', error);
      throw error;
    }
  }

  async deleteWallPostReply(replyId: string): Promise<void> {
    try {
      await apiClient.delete(`/wall/replies/${replyId}`);
    } catch (error) {
      console.error('Failed to delete wall reply:', error);
      throw error;
    }
  }

  // Generate (but don't post) an AI 諮商師 comment for a wall thread. The
  // requester previews it before choosing to share it with their partner.
  async previewWallAiComment(postId: string): Promise<string> {
    try {
      const response = await apiClient.post(`/wall/${postId}/ai-comment/preview`, {}, { timeout: AI_TIMEOUT });
      return response.data.comment as string;
    } catch (error) {
      console.error('Failed to preview wall AI comment:', error);
      throw error;
    }
  }

  // Post a previewed AI 諮商師 comment into the thread (visible to both partners).
  async postWallAiComment(postId: string, content: string): Promise<WallReply> {
    try {
      const response = await apiClient.post(`/wall/${postId}/ai-comment`, { content });
      return response.data.reply as WallReply;
    } catch (error) {
      console.error('Failed to post wall AI comment:', error);
      throw error;
    }
  }

  // Replies plus the shared 情緒翻譯 toggle state for a wall thread.
  async getWallThread(postId: string): Promise<{ replies: WallReply[]; translationEnabled: boolean }> {
    try {
      const response = await apiClient.get(`/wall/${postId}/replies`);
      return {
        replies: (response.data.replies || []) as WallReply[],
        translationEnabled: response.data.translation_enabled === true,
      };
    } catch (error) {
      console.error('Failed to fetch wall thread:', error);
      throw error;
    }
  }

  // Toggle the shared 情緒翻譯 lens for a wall thread.
  async setWallTranslation(postId: string, enabled: boolean): Promise<boolean> {
    try {
      const response = await apiClient.patch(`/wall/${postId}/translation`, { enabled });
      return response.data.translation_enabled === true;
    } catch (error) {
      console.error('Failed to toggle wall translation:', error);
      throw error;
    }
  }

  // Emotion/need translation for every human reply in a wall thread (cached per
  // reply; only untranslated ones cost AI budget).
  async getWallTranslations(postId: string): Promise<MessageTranslationResult> {
    try {
      // ~17s batched LLM call, over the 15s client default (see
      // getEventTranslations). Extend so a slow thread doesn't read as failed.
      const response = await apiClient.get(`/wall/${postId}/translations`, { timeout: 45000 });
      return toTranslationResult(response.data);
    } catch (error) {
      console.error('Failed to fetch wall translations:', error);
      throw error;
    }
  }

  // Custom Gifts API
  // Both partners' custom gifts (createdBy = whose list) plus the keys of the
  // built-in gifts each of them removed/replaced on their own list.
  async getCustomGifts(): Promise<{ gifts: unknown[]; hiddenDefaults: string[]; partnerHiddenDefaults: string[] }> {
    try {
      const response = await apiClient.get('/custom-gifts');
      return {
        gifts: response.data.custom_gifts || [],
        hiddenDefaults: response.data.hidden_defaults || [],
        partnerHiddenDefaults: response.data.partner_hidden_defaults || [],
      };
    } catch (error) {
      console.error('Failed to fetch custom gifts:', error);
      throw error;
    }
  }

  async createCustomGift(gift: {
    title: string;
    description: string;
    cost: number;
    category: 'service' | 'experience' | 'physical' | 'intimate';
    icon?: string;
    /** Key of a built-in gift this one replaces (edit of a default gift). */
    replaces_default?: string;
  }): Promise<unknown> {
    try {
      const response = await apiClient.post('/custom-gifts', gift);
      return response.data.custom_gift;
    } catch (error) {
      console.error('Failed to create custom gift:', error);
      throw error;
    }
  }

  async updateCustomGift(id: string, updates: {
    title?: string;
    description?: string;
    cost?: number;
    category?: 'service' | 'experience' | 'physical' | 'intimate';
    icon?: string;
  }): Promise<unknown> {
    try {
      const response = await apiClient.put(`/custom-gifts/${id}`, updates);
      return response.data.custom_gift;
    } catch (error) {
      console.error('Failed to update custom gift:', error);
      throw error;
    }
  }

  async deleteCustomGift(id: string): Promise<void> {
    try {
      await apiClient.delete(`/custom-gifts/${id}`);
    } catch (error) {
      console.error('Failed to delete custom gift:', error);
      throw error;
    }
  }

  // Remove a built-in gift from the caller's own gift list.
  async hideDefaultGift(key: string): Promise<void> {
    try {
      await apiClient.delete(`/custom-gifts/defaults/${encodeURIComponent(key)}`);
    } catch (error) {
      console.error('Failed to hide default gift:', error);
      throw error;
    }
  }

  // Bring back every removed/replaced built-in gift.
  async restoreDefaultGifts(): Promise<void> {
    try {
      await apiClient.delete('/custom-gifts/defaults/hidden');
    } catch (error) {
      console.error('Failed to restore default gifts:', error);
      throw error;
    }
  }

  // Transform methods for intimacy features
  private transformAlternativePlan(data: unknown): AlternativePlan {
    const d = (data || {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    return {
      id: String(d.id || ''),
      requestId: str(d.request_id),
      title: String(d.title || ''),
      interaction: str(d.interaction),
      timePrep: str(d.time_prep),
      scriptId: str(d.script_id),
      scriptTitle: str(d.script_title),
      scriptScenario: str(d.script_scenario),
      status: (['pending', 'approved', 'disabled'].includes(String(d.status)) ? d.status : 'pending') as AlternativePlanStatus,
      revision: Number(d.revision) || 1,
      approvedByMe: !!d.approved_by_me,
      approvedByPartner: !!d.approved_by_partner,
      createdByMe: !!d.created_by_me,
      updatedByMe: !!d.updated_by_me,
      disabledByMe: !!d.disabled_by_me,
      disabledAt: str(d.disabled_at),
      createdAt: String(d.created_at || ''),
      updatedAt: String(d.updated_at || ''),
    };
  }

  private transformIntimacyRequest(data: unknown): IntimacyRequest {
    const typedData = data as {
      id?: string;
      sender_id?: string;
      receiver_id?: string;
      sender_nickname?: string;
      receiver_nickname?: string;
      message_content?: string;
      request_type?: string;
      roleplay_category?: string;
      script_title?: string;
      script_scenario?: string;
      date_location?: string;
      date_theme?: string;
      scheduled_time?: string;
      status?: string;
      responded_at?: string;
      response_message?: string;
      alternative_type?: string;
      alternative_content?: string;
      alternative_scheduled_time?: string;
      alt_plan_ids?: string[] | null;
      created_at?: string;
      expires_at?: string;
      direction?: 'sent' | 'received';
      requester?: { id?: string; nickname?: string };
      recipient?: { id?: string; nickname?: string };
    };

    return {
      id: typedData?.id || '',
      senderId: typedData?.sender_id || typedData?.requester?.id,
      receiverId: typedData?.receiver_id || typedData?.recipient?.id,
      senderNickname: typedData?.sender_nickname || '',
      receiverNickname: typedData?.receiver_nickname || '',
      messageContent: typedData?.message_content || '',
      requestType: typedData?.request_type || '',
      roleplayCategory: typedData?.roleplay_category,
      scriptTitle: typedData?.script_title,
      scriptScenario: typedData?.script_scenario,
      dateLocation: typedData?.date_location,
      dateTheme: typedData?.date_theme,
      scheduledTime: typedData?.scheduled_time,
      status: typedData?.status || '',
      respondedAt: typedData?.responded_at,
      responseMessage: typedData?.response_message,
      alternativeType: typedData?.alternative_type,
      alternativeContent: typedData?.alternative_content,
      alternativeScheduledTime: typedData?.alternative_scheduled_time,
      altPlanIds: Array.isArray(typedData?.alt_plan_ids) ? typedData.alt_plan_ids : [],
      createdAt: typedData?.created_at || '',
      expiresAt: typedData?.expires_at || '',
      direction: typedData?.direction,
    };
  }

  private transformIntimacyTemplate(data: unknown): IntimacyTemplate {
    const typedData = data as {
      id?: string;
      category?: string;
      time_hint?: string;
      roleplay_setup?: string;
      suggestion_level?: string;
    };

    return {
      id: typedData?.id || '',
      category: typedData?.category || '',
      timeHint: typedData?.time_hint || '',
      roleplaySetup: typedData?.roleplay_setup || '',
      suggestionLevel: typedData?.suggestion_level || '',
    };
  }

  private transformAlternativeOption(data: unknown): AlternativeIntimacyOption {
    const typedData = data as {
      id?: string;
      category?: string;
      title?: string;
      description?: string;
      estimated_duration?: string;
    };

    return {
      id: typedData?.id || '',
      category: typedData?.category || '',
      title: typedData?.title || '',
      description: typedData?.description || '',
      estimatedDuration: typedData?.estimated_duration,
    };
  }

  private transformNotification(data: unknown): Notification {
    const typedData = data as {
      id?: string;
      notification_type?: string;
      title?: string;
      content?: string;
      intimacy_request_id?: string;
      event_id?: string;
      couple_id?: string;
      target_id?: string;
      target_reply_id?: string;
      related_user_nickname?: string;
      is_read?: boolean;
      read_at?: string;
      created_at?: string;
      priority?: number;
    };

    return {
      id: typedData?.id || '',
      notificationType: typedData?.notification_type || '',
      title: typedData?.title || '',
      content: typedData?.content || '',
      intimacyRequestId: typedData?.intimacy_request_id,
      eventId: typedData?.event_id,
      coupleId: typedData?.couple_id,
      targetId: typedData?.target_id || undefined,
      targetReplyId: typedData?.target_reply_id || undefined,
      relatedUserNickname: typedData?.related_user_nickname,
      isRead: typedData?.is_read || false,
      readAt: typedData?.read_at,
      createdAt: typedData?.created_at || '',
      priority: typedData?.priority || 1,
    };
  }

  private normalizePeriodStats(data: unknown): IntimacyRequestPeriodStats {
    const typed = data as { accepted?: number; rejected?: number; unanswered?: number } | undefined;
    const toNumber = (value?: number) => {
      const num = Number(value);
      return Number.isFinite(num) ? num : 0;
    };

    return {
      accepted: toNumber(typed?.accepted),
      rejected: toNumber(typed?.rejected),
      unanswered: toNumber(typed?.unanswered),
    };
  }

  // ---------------------------------------------------------------------------
  // Events × Icebreaker
  // ---------------------------------------------------------------------------

  async previewIcebreaker(rawText: string): Promise<IcebreakerPreview> {
    try {
      const response = await apiClient.post('/events/icebreaker', { rawText }, { timeout: AI_TIMEOUT });
      const p = response.data.preview ?? {};
      return {
        title: p.title || '',
        summary: p.summary || '',
        detail: p.detail || '',
        emotions: Array.isArray(p.emotions) ? p.emotions : [],
        tags: Array.isArray(p.tags) ? p.tags : [],
        toxicityFlags: Array.isArray(p.toxicityFlags) ? p.toxicityFlags : [],
        versions: {
          neutral: p.versions?.neutral || '',
          firm: p.versions?.firm || '',
          warm: p.versions?.warm || '',
        },
      };
    } catch (error: unknown) {
      console.error('Failed to preview icebreaker:', error);
      this.throwApiError(error, tr('無法解析輸入內容', 'Couldn\'t process what you wrote'));
    }
  }

  async createEvent(input: CreateEventInput): Promise<EventRecord> {
    try {
      const payload = {
        title: input.title,
        summary: input.summary,
        detail: input.detail ?? null,
        emotions: input.emotions,
        tags: input.tags,
        toxicity_flags: input.toxicityFlags,
        ai_neutral: input.versions.neutral,
        ai_firm: input.versions.firm,
        ai_warm: input.versions.warm,
        selected_version: input.selectedVersion,
        opening_message: input.openingMessage ?? null,
        is_private: input.isPrivate,
      };
      // Creating an event also seeds the opener and notifies the partner, which
      // can outlast the 15s default on a slow phone connection. A timed-out
      // request has usually been saved already, so retry once instead of
      // surfacing an error that invites a second tap: the server treats a
      // same-title POST within a few minutes as the same conversation and hands
      // back the first one, so the retry can't create a duplicate card.
      const post = () => apiClient.post('/events', payload, { timeout: 30000 });
      let response;
      try {
        response = await post();
      } catch (first: unknown) {
        if ((first as { error_code?: string })?.error_code !== 'TIMEOUT') throw first;
        response = await post();
      }
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to create event:', error);
      this.throwApiError(error, tr('無法建立對話', 'Couldn\'t create the conversation'));
    }
  }

  async listEvents(filters: EventListFilters = {}): Promise<{ events: EventRecord[]; total: number; statusCounts: EventStatusCounts | null }> {
    try {
      const params: Record<string, string | number> = {};
      if (filters.status) params.status = filters.status;
      if (filters.tag) params.tag = filters.tag;
      if (filters.limit) params.limit = filters.limit;
      if (filters.offset) params.offset = filters.offset;
      const response = await apiClient.get('/events', { params });
      const events = (response.data.events || []).map((row: unknown) => this.transformEvent(row));
      return { events, total: response.data.total || 0, statusCounts: response.data.status_counts ?? null };
    } catch (error: unknown) {
      console.error('Failed to list events:', error);
      this.throwApiError(error, tr('無法取得對話列表', 'Couldn\'t load conversations'));
    }
  }

  async getEvent(id: string): Promise<EventRecord> {
    try {
      const response = await apiClient.get(`/events/${id}`);
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to fetch event:', error);
      this.throwApiError(error, tr('無法取得對話詳情', 'Couldn\'t load the conversation details'));
    }
  }

  async updateEvent(id: string, input: { title?: string; summary?: string }): Promise<EventRecord> {
    try {
      const response = await apiClient.patch(`/events/${id}`, input);
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to update event:', error);
      this.throwApiError(error, tr('無法更新對話內容', 'Couldn\'t update the conversation'));
    }
  }

  async updateEventMessage(eventId: string, messageId: string, content: string): Promise<EventMessage> {
    try {
      const response = await apiClient.patch(`/events/${eventId}/messages/${messageId}`, { content });
      return this.transformEventMessage(response.data.message);
    } catch (error: unknown) {
      console.error('Failed to update event message:', error);
      this.throwApiError(error, tr('無法更新訊息', 'Couldn\'t update the message'));
    }
  }

  async replyToEvent(id: string, content: string): Promise<EventMessage> {
    try {
      const response = await apiClient.post(`/events/${id}/messages`, { content });
      return this.transformEventMessage(response.data.message);
    } catch (error: unknown) {
      console.error('Failed to reply to event:', error);
      this.throwApiError(error, tr('無法送出訊息', 'Couldn\'t send the message'));
    }
  }

  async previewReplyRewrite(eventId: string, rawReply: string): Promise<ReplyRewritePreview> {
    try {
      const response = await apiClient.post(`/events/${eventId}/messages/preview-rewrite`, { rawReply }, { timeout: AI_TIMEOUT });
      const p = response.data.preview ?? {};
      return {
        versions: {
          neutral: p.versions?.neutral || '',
          firm: p.versions?.firm || '',
          warm: p.versions?.warm || '',
        },
        toxicityFlags: Array.isArray(p.toxicityFlags) ? p.toxicityFlags : [],
      };
    } catch (error: unknown) {
      console.error('Failed to preview reply rewrite:', error);
      this.throwApiError(error, tr('無法改寫回覆，請稍後再試', 'Couldn\'t rewrite the reply. Please try again in a moment'));
    }
  }

  // Analyze a reply draft before sending — the per-message emotion meter. Not
  // persisted; cached server-side per draft so re-checking is free.
  async analyzeDraft(eventId: string, draft: string): Promise<DraftAnalysis> {
    try {
      const response = await apiClient.post(`/events/${eventId}/messages/analyze-draft`, { draft }, { timeout: AI_TIMEOUT });
      const a = response.data.analysis ?? {};
      return {
        emotions: Array.isArray(a.emotions) ? a.emotions : [],
        partnerHears: {
          misread: a.partnerHears?.misread || '',
          real: a.partnerHears?.real || '',
        },
        need: a.need || '',
        rewrite: a.rewrite || '',
        toxicityFlags: Array.isArray(a.toxicityFlags) ? a.toxicityFlags : [],
      };
    } catch (error: unknown) {
      console.error('Failed to analyze draft:', error);
      this.throwApiError(error, tr('情緒檢測暫時無法產生，請稍後再試', 'The emotion check can\'t be generated right now. Please try again in a moment'));
    }
  }

  // Preview AI "接住情緒" coaching for the receiver — an empathy note plus three
  // validating responses. Not persisted; the user picks one to insert/send.
  async previewEmotionAcceptance(eventId: string): Promise<EmotionAcceptancePreview> {
    try {
      const response = await apiClient.post(`/events/${eventId}/messages/preview-acceptance`, undefined, { timeout: AI_TIMEOUT });
      const p = response.data.preview ?? {};
      return {
        empathy: p.empathy || '',
        acceptances: Array.isArray(p.acceptances)
          ? p.acceptances
              .filter((a: unknown): a is EmotionAcceptance => !!a && typeof (a as EmotionAcceptance).text === 'string')
              .map((a: EmotionAcceptance) => ({ label: a.label || '', text: a.text }))
          : [],
        toxicityFlags: Array.isArray(p.toxicityFlags) ? p.toxicityFlags : [],
      };
    } catch (error: unknown) {
      console.error('Failed to preview emotion acceptance:', error);
      this.throwApiError(error, tr('AI 接住情緒建議暫時無法產生，請稍後再試', 'AI suggestions for holding their feelings can\'t be generated right now. Please try again in a moment'));
    }
  }

  // Preview an AI 諮商師 comment for an event (not persisted until posted).
  async previewEventAiComment(eventId: string): Promise<string> {
    try {
      const response = await apiClient.post(`/events/${eventId}/ai-comment/preview`, undefined, { timeout: AI_TIMEOUT });
      return response.data.comment || '';
    } catch (error: unknown) {
      console.error('Failed to preview event AI comment:', error);
      this.throwApiError(error, tr('AI 諮商師暫時無法回應，請稍後再試', 'The AI counselor can\'t respond right now. Please try again in a moment'));
    }
  }

  // Post a previewed AI 諮商師 comment into the event thread.
  async postEventAiComment(eventId: string, content: string): Promise<EventMessage> {
    try {
      const response = await apiClient.post(`/events/${eventId}/ai-comment`, { content });
      return this.transformEventMessage(response.data.message);
    } catch (error: unknown) {
      console.error('Failed to post event AI comment:', error);
      this.throwApiError(error, tr('無法新增 AI 留言，請稍後再試', 'Couldn\'t add the AI comment. Please try again in a moment'));
    }
  }

  // Toggle the shared 情緒翻譯 (emotion/need translation) lens for an event thread.
  async setEventTranslation(eventId: string, enabled: boolean): Promise<boolean> {
    try {
      const response = await apiClient.patch(`/events/${eventId}/translation`, { enabled });
      return response.data.translation_enabled === true;
    } catch (error: unknown) {
      console.error('Failed to toggle event translation:', error);
      this.throwApiError(error, tr('無法更新情緒翻譯設定，請稍後再試', 'Couldn\'t update the emotion translation setting. Please try again in a moment'));
    }
  }

  // Fetch the emotion/need translation for every human message in an event
  // thread (cached per message; only untranslated ones cost AI budget).
  async getEventTranslations(eventId: string): Promise<MessageTranslationResult> {
    try {
      // The batched LLM translation of a thread takes ~17s in prod, over the
      // 15s client default — bump this call so users don't see a false
      // "情緒翻譯失敗" while the server actually succeeds (returns 200).
      const response = await apiClient.get(`/events/${eventId}/translations`, { timeout: 45000 });
      return toTranslationResult(response.data);
    } catch (error: unknown) {
      console.error('Failed to fetch event translations:', error);
      this.throwApiError(error, tr('情緒翻譯暫時無法產生，請稍後再試', 'Emotion translation can\'t be generated right now. Please try again in a moment'));
    }
  }

  // Fetch the post-conflict 治療摘要 for a resolved event. Generated once and
  // shared to both partners, so re-opens are free.
  async getEventTherapyNote(eventId: string): Promise<TherapyNote> {
    try {
      const response = await apiClient.get(`/events/${eventId}/therapy-note`);
      return response.data.therapyNote as TherapyNote;
    } catch (error: unknown) {
      console.error('Failed to fetch therapy note:', error);
      this.throwApiError(error, tr('治療摘要暫時無法產生，請稍後再試', 'Session notes can\'t be generated right now. Please try again in a moment'));
    }
  }

  // ---- 情緒深潛 Emotional Deep Dive ----
  // The whole journey is server-persisted, so closing the UI is a pause and
  // these resume it. AI calls pass skipBillingRedirect: a daily-quota 429 must
  // NOT nuke the in-progress journey — the user just writes it themselves.

  // Start a new journey, or resume the caller's open one. Optional eventId seeds
  // the current conflict (Entry A).
  async startDeepDive(eventId?: string): Promise<DeepDiveJourney> {
    try {
      const response = await apiClient.post('/deep-dive', eventId ? { event_id: eventId } : {});
      return response.data.journey as DeepDiveJourney;
    } catch (error: unknown) {
      console.error('Failed to start deep dive:', error);
      this.throwApiError(error, tr('暫時沒辦法開始情緒深潛，請稍後再試', 'Couldn\'t start the emotion deep dive right now. Please try again in a moment'));
    }
  }

  // The caller's resume point (their most recent unfinished journey), or null.
  async getActiveDeepDive(): Promise<DeepDiveJourney | null> {
    try {
      const response = await apiClient.get('/deep-dive/active');
      return (response.data.journey ?? null) as DeepDiveJourney | null;
    } catch (error: unknown) {
      console.error('Failed to fetch active deep dive:', error);
      this.throwApiError(error, tr('暫時讀不到你的情緒深潛進度', 'Couldn\'t load your emotion deep dive progress right now'));
    }
  }

  async getDeepDive(id: string): Promise<DeepDiveJourney> {
    try {
      const response = await apiClient.get(`/deep-dive/${id}`);
      return response.data.journey as DeepDiveJourney;
    } catch (error: unknown) {
      console.error('Failed to fetch deep dive:', error);
      this.throwApiError(error, tr('暫時讀不到這段情緒深潛', 'Couldn\'t load this emotion deep dive right now'));
    }
  }

  // Journeys a partner shared with the caller that still await them.
  async getDeepDiveInbox(): Promise<DeepDiveInboxItem[]> {
    try {
      const response = await apiClient.get('/deep-dive/inbox');
      return (response.data.journeys ?? []) as DeepDiveInboxItem[];
    } catch (error: unknown) {
      console.error('Failed to fetch deep dive inbox:', error);
      this.throwApiError(error, tr('暫時讀不到伴侶分享的內容', 'Couldn\'t load what your partner shared right now'));
    }
  }

  // Save a step's answers and move the resume pointer. `skip` records that the
  // current step was skipped.
  async saveDeepDiveStep(id: string, step: DeepDiveStep, patch?: Partial<DeepDiveState>, skip?: boolean): Promise<DeepDiveJourney> {
    try {
      const response = await apiClient.patch(`/deep-dive/${id}/step`, { step, patch, skip: !!skip });
      return response.data.journey as DeepDiveJourney;
    } catch (error: unknown) {
      console.error('Failed to save deep dive step:', error);
      this.throwApiError(error, tr('這一步暫時存不起來，你寫的內容還在，請再試一次', 'This step couldn\'t be saved right now. What you wrote is still here; please try again'));
    }
  }

  async saveDeepDiveLetter(id: string, kind: 'past' | 'compassion' | 'partner', content: string): Promise<void> {
    try {
      await apiClient.put(`/deep-dive/${id}/letter`, { kind, content });
    } catch (error: unknown) {
      console.error('Failed to save deep dive letter:', error);
      this.throwApiError(error, tr('這封信暫時存不起來，你寫的內容還在，請再試一次', 'This letter couldn\'t be saved right now. What you wrote is still here; please try again'));
    }
  }

  async deepDiveReflect(id: string, step: 'emotion' | 'memory' | 'past' | 'partner_mirror', draft?: string): Promise<DeepDiveReflection> {
    try {
      const response = await apiClient.post(`/deep-dive/${id}/ai/reflect`, { step, draft }, { timeout: 45000, skipBillingRedirect: true });
      return response.data as DeepDiveReflection;
    } catch (error: unknown) {
      console.error('Failed to get deep dive reflection:', error);
      this.throwApiError(error, tr('AI 暫時想不出來，你還是可以自己寫', 'The AI can\'t think of anything right now. You can still write it yourself'));
    }
  }

  async deepDiveLetterAi(id: string, letterKind: 'compassion' | 'partner', draft?: string): Promise<DeepDiveLetterAi> {
    try {
      const response = await apiClient.post(`/deep-dive/${id}/ai/letter`, { letterKind, draft }, { timeout: 45000, skipBillingRedirect: true });
      return response.data as DeepDiveLetterAi;
    } catch (error: unknown) {
      console.error('Failed to get deep dive letter draft:', error);
      this.throwApiError(error, tr('AI 暫時想不出來，你還是可以自己寫', 'The AI can\'t think of anything right now. You can still write it yourself'));
    }
  }

  async shareDeepDive(id: string): Promise<DeepDiveJourney> {
    try {
      const response = await apiClient.post(`/deep-dive/${id}/share`);
      return response.data.journey as DeepDiveJourney;
    } catch (error: unknown) {
      console.error('Failed to share deep dive:', error);
      this.throwApiError(error, tr('暫時沒辦法分享，你的信已經存好了，請稍後再試一次', 'Can\'t share right now. Your letter is saved; please try again in a moment'));
    }
  }

  async deepDivePartnerRead(id: string): Promise<void> {
    try {
      await apiClient.post(`/deep-dive/${id}/partner/read`);
    } catch (error: unknown) {
      console.error('Failed to mark deep dive read:', error);
      this.throwApiError(error, tr('暫時存不起來，請再試一次', 'Couldn\'t save right now. Please try again'));
    }
  }

  async deepDivePartnerMirror(id: string, mirror: string): Promise<void> {
    try {
      await apiClient.put(`/deep-dive/${id}/partner/mirror`, { mirror });
    } catch (error: unknown) {
      console.error('Failed to save mirror:', error);
      this.throwApiError(error, tr('暫時存不起來，你寫的內容還在，請再試一次', 'Couldn\'t save right now. What you wrote is still here; please try again'));
    }
  }

  async deepDivePartnerValidation(id: string, validation: DeepDiveValidation): Promise<void> {
    try {
      await apiClient.put(`/deep-dive/${id}/partner/validation`, validation);
    } catch (error: unknown) {
      console.error('Failed to save validation:', error);
      this.throwApiError(error, tr('暫時存不起來，你寫的內容還在，請再試一次', 'Couldn\'t save right now. What you wrote is still here; please try again'));
    }
  }

  async deepDivePartnerResponse(id: string, response: string): Promise<void> {
    try {
      await apiClient.put(`/deep-dive/${id}/partner/response`, { response });
    } catch (error: unknown) {
      console.error('Failed to save response:', error);
      this.throwApiError(error, tr('暫時存不起來，你寫的內容還在，請再試一次', 'Couldn\'t save right now. What you wrote is still here; please try again'));
    }
  }

  async deepDiveRepair(id: string, payload: { shared_understanding?: string; agreed_action?: string }): Promise<DeepDiveJourney> {
    try {
      const response = await apiClient.post(`/deep-dive/${id}/repair`, payload);
      return response.data.journey as DeepDiveJourney;
    } catch (error: unknown) {
      console.error('Failed to finish deep dive:', error);
      this.throwApiError(error, tr('暫時存不起來，請再試一次', 'Couldn\'t save right now. Please try again'));
    }
  }

  async abandonDeepDive(id: string): Promise<void> {
    try {
      await apiClient.post(`/deep-dive/${id}/abandon`);
    } catch (error: unknown) {
      console.error('Failed to abandon deep dive:', error);
      this.throwApiError(error, tr('暫時沒辦法結束，請再試一次', 'Couldn\'t finish right now. Please try again'));
    }
  }

  // Owner cancels + permanently deletes a journey (and all its letters).
  async deleteDeepDive(id: string): Promise<void> {
    try {
      await apiClient.delete(`/deep-dive/${id}`);
    } catch (error: unknown) {
      console.error('Failed to delete deep dive:', error);
      this.throwApiError(error, tr('暫時沒辦法刪除，請稍後再試一次', 'Couldn\'t delete right now. Please try again in a moment'));
    }
  }

  // ---- 引導模式 (Therapist Mode) ----

  // Current facilitation session state + scoreboard (null when none started).
  async getFacilitation(eventId: string): Promise<FacilitationSession | null> {
    try {
      const response = await apiClient.get(`/events/${eventId}/facilitation`);
      return (response.data.session ?? null) as FacilitationSession | null;
    } catch (error: unknown) {
      console.error('Failed to fetch facilitation:', error);
      this.throwApiError(error, tr('無法載入引導進度，請稍後再試', 'Couldn\'t load the guided practice progress. Please try again in a moment'));
    }
  }

  // Start (or resume) a facilitated session; returns the first therapist turn.
  async startFacilitation(eventId: string): Promise<FacilitationAdvance> {
    try {
      const response = await apiClient.post(`/events/${eventId}/facilitation/start`, undefined, { timeout: AI_TIMEOUT });
      return {
        session: (response.data.session ?? null) as FacilitationSession | null,
        message: response.data.message ? this.transformEventMessage(response.data.message) : null,
      };
    } catch (error: unknown) {
      console.error('Failed to start facilitation:', error);
      this.throwApiError(error, tr('無法開始引導，請稍後再試', 'Couldn\'t start the guided practice. Please try again in a moment'));
    }
  }

  // Advance the session after the awaited partner has replied.
  async advanceFacilitation(eventId: string): Promise<FacilitationAdvance> {
    try {
      const response = await apiClient.post(`/events/${eventId}/facilitation/next`, undefined, { timeout: AI_TIMEOUT });
      return {
        session: (response.data.session ?? null) as FacilitationSession | null,
        message: response.data.message ? this.transformEventMessage(response.data.message) : null,
      };
    } catch (error: unknown) {
      console.error('Failed to advance facilitation:', error);
      this.throwApiError(error, tr('引導暫時無法繼續，請稍後再試', 'The guided practice can\'t continue right now. Please try again in a moment'));
    }
  }

  async endFacilitation(eventId: string): Promise<FacilitationSession | null> {
    try {
      const response = await apiClient.post(`/events/${eventId}/facilitation/end`);
      return (response.data.session ?? null) as FacilitationSession | null;
    } catch (error: unknown) {
      console.error('Failed to end facilitation:', error);
      this.throwApiError(error, tr('無法結束引導，請稍後再試', 'Couldn\'t end the guided practice. Please try again in a moment'));
    }
  }

  async markEventMessageRead(eventId: string, msgId: string): Promise<void> {
    try {
      await apiClient.put(`/events/${eventId}/messages/${msgId}/read`);
    } catch (error: unknown) {
      console.error('Failed to mark event message read:', error);
      // Silent: read receipts are best-effort
    }
  }

  // The old 標記為解決 → 確認解決 handshake had a client method per step. 一起收尾
  // replaced both and they had zero callers left. The backend keeps its
  // /resolve-request and /resolve-confirm aliases for old clients still in the
  // wild; there is no reason for this one to call them.

  // ---------------------------------------------------------------------------
  // 一起收尾 — closure ceremony (Batch 1)
  // ---------------------------------------------------------------------------
  // Every closure error carries an actionable error_code the UI branches on.
  // We deliberately throw the enriched error rather than swallowing it so
  // ClosurePanel can render specific copy per code.

  async startEventClosure(id: string): Promise<{ created: boolean; closure: EventClosure }> {
    try {
      const response = await apiClient.post(`/events/${id}/closure/start`);
      // "Did I start this, or join one already running?" is signalled by
      // 201-vs-200 only — there is no `created` field in the body, so reading
      // one made this always false.
      const created = response.status === 201;
      console.log('[closure] start', { eventId: id, created });
      return { created, closure: response.data.closure };
    } catch (error: unknown) {
      console.error('[closure] start failed', error);
      this.throwApiError(error, tr('無法開始一起收尾，請稍後再試', 'Couldn\'t start wrapping up together. Please try again in a moment'));
    }
  }

  async getEventClosure(id: string): Promise<EventClosure> {
    try {
      const response = await apiClient.get(`/events/${id}/closure`);
      return response.data.closure;
    } catch (error: unknown) {
      console.error('[closure] fetch failed', error);
      this.throwApiError(error, tr('無法取得收尾狀態', 'Couldn\'t load the wrap-up status'));
    }
  }

  async closureAssist(id: string, field: ClosureAssistField): Promise<{ options: string[] }> {
    try {
      // skipBillingRedirect: a quota-exhausted 幫我想一個 must NOT yank the user
      // to the paywall — that unmounts the composer and loses the commitment
      // they were typing. ClosurePanel catches AI_DAILY_LIMIT_REACHED and shows
      // a warning toast ("你仍然可以自己寫") instead. See the interceptor.
      const response = await apiClient.post(
        `/events/${id}/closure/assist`,
        { field },
        { skipBillingRedirect: true, timeout: AI_TIMEOUT }
      );
      console.log('[closure] assist', { eventId: id, field, count: response.data?.options?.length });
      return { options: Array.isArray(response.data?.options) ? response.data.options : [] };
    } catch (error: unknown) {
      console.error('[closure] assist failed', error);
      this.throwApiError(error, tr('幫我想一個暫時無法使用', '"Suggest one" is unavailable right now'));
    }
  }

  async submitClosure(
    id: string,
    payload: { commitment: string; sharedDecision?: string | null }
  ): Promise<EventClosure> {
    try {
      const body: Record<string, unknown> = { commitment: payload.commitment };
      if (payload.sharedDecision !== undefined) body.sharedDecision = payload.sharedDecision;
      const response = await apiClient.post(`/events/${id}/closure/submit`, body);
      console.log('[closure] submit', { eventId: id, hasDecision: !!payload.sharedDecision });
      return response.data.closure;
    } catch (error: unknown) {
      console.error('[closure] submit failed', error);
      this.throwApiError(error, tr('無法送出你的約定', 'Couldn\'t send your commitment'));
    }
  }

  async skipClosure(id: string, reason?: string | null): Promise<EventClosure> {
    try {
      const body: Record<string, unknown> = {};
      if (reason) body.reason = reason;
      const response = await apiClient.post(`/events/${id}/closure/skip`, body);
      console.log('[closure] skip', { eventId: id });
      return response.data.closure;
    } catch (error: unknown) {
      console.error('[closure] skip failed', error);
      this.throwApiError(error, tr('無法跳過', 'Couldn\'t skip'));
    }
  }

  // Cancel is only allowed while NOBODY has written, so it deletes the closure
  // row outright and answers { success, message } — there is no event body to
  // read, and no closure left to serialize.
  async cancelClosure(id: string): Promise<void> {
    try {
      await apiClient.post(`/events/${id}/closure/cancel`);
      console.log('[closure] cancel', { eventId: id });
    } catch (error: unknown) {
      console.error('[closure] cancel failed', error);
      this.throwApiError(error, tr('無法取消一起收尾', 'Couldn\'t cancel the wrap-up'));
    }
  }

  // 取消收尾 once someone HAS written. Distinct from cancelClosure (which the
  // server refuses at that point) and, crucially, from reopenEvent — /reopen
  // nulls therapy_note, so routing this intent there silently destroyed the AI
  // summary the couple had just earned. This drops only draft commitments.
  async abandonClosure(id: string): Promise<void> {
    try {
      await apiClient.post(`/events/${id}/closure/abandon`);
      console.log('[closure] abandon', { eventId: id });
    } catch (error: unknown) {
      console.error('[closure] abandon failed', error);
      this.throwApiError(error, tr('無法回到討論，請稍後再試', 'Couldn\'t return to the discussion. Please try again in a moment'));
    }
  }

  async finalizeClosure(id: string): Promise<EventClosure> {
    try {
      const response = await apiClient.post(`/events/${id}/closure/finalize`);
      console.log('[closure] finalize', { eventId: id });
      return response.data.closure;
    } catch (error: unknown) {
      console.error('[closure] finalize failed', error);
      this.throwApiError(error, tr('無法先這樣完成', 'Couldn\'t finish as-is'));
    }
  }

  async retryClosureInsight(id: string): Promise<EventClosure> {
    try {
      const response = await apiClient.post(`/events/${id}/closure/insight`, undefined, { timeout: AI_TIMEOUT });
      console.log('[closure] insight retry', { eventId: id });
      return response.data.closure;
    } catch (error: unknown) {
      console.error('[closure] insight retry failed', error);
      this.throwApiError(error, tr('無法重新產生見解', 'Couldn\'t regenerate the insight'));
    }
  }

  // Re-open a resolved event so the couple can keep discussing.
  async reopenEvent(id: string): Promise<EventRecord> {
    try {
      const response = await apiClient.post(`/events/${id}/reopen`);
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to reopen event:', error);
      this.throwApiError(error, tr('無法重新開啟對話', 'Couldn\'t reopen the conversation'));
    }
  }

  async getEventAnalytics(): Promise<EventAnalyticsData> {
    try {
      const response = await apiClient.get('/events/analytics');
      const a = response.data.analytics ?? {};
      return {
        counts: {
          last7: Number(a.counts?.last7) || 0,
          last30: Number(a.counts?.last30) || 0,
        },
        resolutionRate: Number(a.resolution_rate) || 0,
        avgResolutionHours: a.avg_resolution_hours == null ? null : Number(a.avg_resolution_hours),
        tagDistribution: Array.isArray(a.tag_distribution) ? a.tag_distribution : [],
        emotionDistribution: Array.isArray(a.emotion_distribution) ? a.emotion_distribution : [],
        dailyTrend: Array.isArray(a.daily_trend) ? a.daily_trend : [],
        hotspotHours: Array.isArray(a.hotspot_hours) ? a.hotspot_hours : [],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch event analytics:', error);
      this.throwApiError(error, tr('無法取得分析資料', 'Couldn\'t load insights'));
    }
  }

  // Fetch (or generate) the between-sessions 諮商摘要 for the couple's recent
  // events. Returns a discriminated result so the caller can distinguish the
  // real summary from the expected "not paired" / "no events" states, which the
  // server returns as HTTP 200 with success:false + an error_code (per CLAUDE.md
  // — a reached quota is thrown, but these guided states are not errors).
  async getTherapySummary(days = 14): Promise<TherapySummaryResult> {
    try {
      const response = await apiClient.get('/events/therapy-summary', { params: { days } });
      const d = response.data ?? {};
      if (d.success === false) {
        return {
          ok: false,
          errorCode: (d.error_code as 'NOT_PAIRED' | 'NO_EVENTS') ?? 'NO_EVENTS',
          message: d.message ?? tr('目前還沒有可整理的事件。', 'There are no events to summarize yet.'),
        };
      }
      return {
        ok: true,
        summary: d.summary as TherapySummary,
        period: d.period as { days: number; label: string; eventCount: number },
        cached: d.cached === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch therapy summary:', error);
      // Quota exhaustion (429) and true failures still throw with error_code
      // preserved, so the view can surface the specific quota message.
      this.throwApiError(error, tr('諮商摘要暫時無法產生，請稍後再試', 'The counseling summary can\'t be generated right now. Please try again in a moment'));
    }
  }

  // The couple's recurring 溝通模式 across their recent resolved conflicts. On
  // demand (costs one AI credit) and cached server-side, so re-opens are free.
  async getCommunicationPattern(): Promise<CommunicationPatternResult> {
    try {
      const response = await apiClient.get('/events/communication-pattern');
      const d = response.data ?? {};
      if (d.success === false) {
        return {
          ok: false,
          errorCode: (d.error_code as 'NOT_PAIRED' | 'NOT_ENOUGH_EVENTS') ?? 'NOT_ENOUGH_EVENTS',
          message: d.message ?? tr('再多說開幾件事，就能看見你們的溝通模式了。', 'Talk through a few more issues and you\'ll start to see your communication patterns.'),
          progress: d.progress as { have: number; need: number } | undefined,
        };
      }
      return {
        ok: true,
        pattern: d.pattern as CommunicationPattern,
        eventCount: Number(d.eventCount ?? 0),
        cached: d.cached === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch communication pattern:', error);
      // Quota exhaustion (429) and true failures still throw with error_code
      // preserved, so the view can surface the specific quota message.
      this.throwApiError(error, tr('溝通模式暫時無法產生，請稍後再試', 'Communication patterns can\'t be generated right now. Please try again in a moment'));
    }
  }

  // Past 諮商摘要 snapshots for the couple, newest first. Each entry carries its
  // full summary so re-opening an old one is instant and costs no AI credit — the
  // whole point is to avoid regenerating (and re-paying for) the same digest.
  async getTherapySummaryHistory(): Promise<TherapySummaryHistoryEntry[]> {
    try {
      const response = await apiClient.get('/events/therapy-summary/history');
      return (response.data?.history as TherapySummaryHistoryEntry[]) ?? [];
    } catch (error: unknown) {
      console.error('Failed to fetch therapy summary history:', error);
      return [];
    }
  }

  // --- Counseling Issues (Level 1) & Recurring Patterns (Level 2) -----------

  async getEventIssues(eventId: string): Promise<{ extractionStatus: string | null; extractedAt?: string | null; issues: CounselingIssue[] }> {
    try {
      const response = await apiClient.get(`/events/${eventId}/issues`, { timeout: AI_TIMEOUT });
      const d = response.data ?? {};
      return {
        extractionStatus: (d.extractionStatus as string | null) ?? null,
        extractedAt: (d.extractedAt as string | null) ?? null,
        issues: (d.issues as CounselingIssue[]) ?? [],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch event issues:', error);
      this.throwApiError(error, tr('無法取得建議議題，請稍後再試', 'Couldn\'t load suggested topics. Please try again in a moment.'));
    }
  }

  async retryEventIssueExtraction(eventId: string): Promise<{ extractionStatus: string | null; issues: CounselingIssue[] }> {
    try {
      const response = await apiClient.post(`/events/${eventId}/issues/extract`, {}, { timeout: AI_TIMEOUT });
      const d = response.data ?? {};
      return {
        extractionStatus: (d.extractionStatus as string | null) ?? null,
        issues: (d.issues as CounselingIssue[]) ?? [],
      };
    } catch (error: unknown) {
      console.error('Failed to retry event issue extraction:', error);
      this.throwApiError(error, tr('暫時無法整理未解議題，請稍後再試', 'Couldn\'t extract topics right now. Please try again in a moment.'));
    }
  }

  async getCounselingSummaryItems(): Promise<CounselingSummaryItems> {
    try {
      const response = await apiClient.get('/events/counseling-summary/items');
      const d = response.data ?? {};
      return {
        confirmedIssues: (d.confirmedIssues as CounselingIssue[]) ?? [],
        pendingSuggestions: (d.pendingSuggestions as CounselingIssue[]) ?? [],
        patterns: (d.patterns as RecurringPattern[]) ?? [],
        thresholds: (d.thresholds as { emergingMin: number; recurringMin: number }) ?? { emergingMin: 2, recurringMin: 3 },
      };
    } catch (error: unknown) {
      console.error('Failed to fetch counseling summary items:', error);
      return {
        confirmedIssues: [],
        pendingSuggestions: [],
        patterns: [],
        thresholds: { emergingMin: 2, recurringMin: 3 },
      };
    }
  }

  async editCounselingIssue(
    issueId: string,
    payload: { title?: string; description?: string; context?: string; underlyingNeeds?: string[] }
  ): Promise<CounselingIssue> {
    try {
      const response = await apiClient.patch(`/events/counseling-issues/${issueId}`, payload);
      return response.data.issue as CounselingIssue;
    } catch (error: unknown) {
      console.error('Failed to edit counseling issue:', error);
      this.throwApiError(error, tr('無法更新議題，請稍後再試', 'Couldn\'t update the topic. Please try again.'));
    }
  }

  async confirmCounselingIssue(
    issueId: string,
    payload?: {
      title?: string;
      description?: string;
      context?: string;
      underlyingNeeds?: string[];
      mergeIntoIssueId?: string | null;
    }
  ): Promise<{ merged: boolean; alreadyConfirmed?: boolean; issue: CounselingIssue }> {
    try {
      const response = await apiClient.post(`/events/counseling-issues/${issueId}/confirm`, payload ?? {}, { timeout: AI_TIMEOUT });
      return {
        merged: response.data?.merged === true,
        alreadyConfirmed: response.data?.alreadyConfirmed === true,
        issue: response.data.issue as CounselingIssue,
      };
    } catch (error: unknown) {
      console.error('Failed to confirm counseling issue:', error);
      this.throwApiError(error, tr('無法加入諮商摘要，請稍後再試', 'Couldn\'t add to Counseling Summary. Please try again.'));
    }
  }

  async dismissCounselingIssue(issueId: string): Promise<CounselingIssue> {
    try {
      const response = await apiClient.post(`/events/counseling-issues/${issueId}/dismiss`);
      return response.data.issue as CounselingIssue;
    } catch (error: unknown) {
      console.error('Failed to dismiss counseling issue:', error);
      this.throwApiError(error, tr('無法略過這個議題，請稍後再試', 'Couldn\'t dismiss this topic. Please try again.'));
    }
  }

  async analyzeRecurringPatterns(): Promise<{ updated: number; created: number; patterns: RecurringPattern[] }> {
    try {
      const response = await apiClient.post('/events/recurring-patterns/analyze', {}, { timeout: AI_TIMEOUT });
      const d = response.data ?? {};
      return {
        updated: Number(d.updated ?? 0),
        created: Number(d.created ?? 0),
        patterns: (d.patterns as RecurringPattern[]) ?? [],
      };
    } catch (error: unknown) {
      console.error('Failed to analyze recurring patterns:', error);
      this.throwApiError(error, tr('暫時無法更新反覆主題，請稍後再試', 'Couldn\'t refresh recurring themes right now.'));
    }
  }

  async editRecurringPattern(
    patternId: string,
    payload: { title?: string; description?: string; category?: string }
  ): Promise<RecurringPattern> {
    try {
      const response = await apiClient.patch(`/events/recurring-patterns/${patternId}`, payload);
      return response.data.pattern as RecurringPattern;
    } catch (error: unknown) {
      console.error('Failed to edit recurring pattern:', error);
      this.throwApiError(error, tr('無法更新反覆主題，請稍後再試', 'Couldn\'t update this recurring theme. Please try again.'));
    }
  }

  async confirmRecurringPattern(
    patternId: string,
    payload?: { title?: string; description?: string; category?: string }
  ): Promise<RecurringPattern> {
    try {
      const response = await apiClient.post(`/events/recurring-patterns/${patternId}/confirm`, payload ?? {});
      return response.data.pattern as RecurringPattern;
    } catch (error: unknown) {
      console.error('Failed to confirm recurring pattern:', error);
      this.throwApiError(error, tr('無法加入諮商摘要，請稍後再試', 'Couldn\'t add this theme to Counseling Summary. Please try again.'));
    }
  }

  async dismissRecurringPattern(patternId: string): Promise<RecurringPattern> {
    try {
      const response = await apiClient.post(`/events/recurring-patterns/${patternId}/dismiss`);
      return response.data.pattern as RecurringPattern;
    } catch (error: unknown) {
      console.error('Failed to dismiss recurring pattern:', error);
      this.throwApiError(error, tr('無法略過這個反覆主題，請稍後再試', 'Couldn\'t dismiss this recurring theme. Please try again.'));
    }
  }

  // Fetch (or generate) 話題建議 for the couple's recent events. Same
  // discriminated-result shape as getTherapySummary, but the only expected
  // non-error state is NOT_PAIRED — there is no "no events" guard, the server
  // widens its lookback and returns general topics instead.
  async getTherapyTopics(days = 14): Promise<TherapyTopicsResult> {
    try {
      // Generating 3-5 topics with reasoning is an AI call — it routinely
      // outruns the client's default 15s timeout, which surfaced to users as a
      // "連線逾時" error on the 產生話題建議 button. Give it the same extended
      // window as every other AI-generating request.
      const response = await apiClient.get('/events/therapy-topics', { params: { days }, timeout: AI_TIMEOUT });
      const d = response.data ?? {};
      if (d.success === false) {
        return {
          ok: false,
          errorCode: (d.error_code as 'NOT_PAIRED') ?? 'NOT_PAIRED',
          message: d.message ?? tr('先和另一半配對，就能開始收到話題建議。', 'Pair with your partner to start getting topic suggestions.'),
        };
      }
      return {
        ok: true,
        inputHash: d.inputHash as string,
        topics: d.topics as TherapyTopics,
        period: d.period as TherapyTopicsPeriod,
        selections: (d.selections ?? {}) as Record<number, TherapyTopicSelection>,
        cached: d.cached === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch therapy topics:', error);
      this.throwApiError(error, tr('話題建議暫時無法產生，請稍後再試', 'Topic suggestions can\'t be generated right now. Please try again in a moment'));
    }
  }

  async getTherapyTopicsHistory(): Promise<TherapyTopicsHistoryEntry[]> {
    try {
      const response = await apiClient.get('/events/therapy-topics/history');
      return (response.data?.history as TherapyTopicsHistoryEntry[]) ?? [];
    } catch (error: unknown) {
      console.error('Failed to fetch therapy topics history:', error);
      return [];
    }
  }

  // Mark an AI-suggested topic 加入諮商/先收藏/不相關 and/or save notes.
  // Either field alone is valid — omit the one you're not changing. Throws on
  // failure so an optimistic UI update can be rolled back.
  async setTherapyTopicSelection(
    inputHash: string,
    topicIndex: number,
    update: { status?: TherapyTopicSelectionStatus | null; notes?: string }
  ): Promise<TherapyTopicSelection & { topicIndex: number }> {
    try {
      const response = await apiClient.put(`/events/therapy-topics/${inputHash}/selections/${topicIndex}`, update);
      return response.data?.selection as TherapyTopicSelection & { topicIndex: number };
    } catch (error: unknown) {
      console.error('Failed to update therapy topic selection:', error);
      this.throwApiError(error, tr('更新失敗，請稍後再試', 'Couldn\'t update. Please try again in a moment'));
    }
  }

  // The static 話題庫 — always available, no AI cost. Merges in the caller's
  // own selections in one round trip.
  async getTherapyTopicLibrary(): Promise<TherapyTopicLibraryResult> {
    try {
      const response = await apiClient.get('/events/therapy-topics/library');
      return {
        library: (response.data?.library ?? []) as TherapyTopicLibraryEntry[],
        selections: (response.data?.selections ?? {}) as Record<string, TherapyTopicSelection>,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch therapy topic library:', error);
      return { library: [], selections: {} };
    }
  }

  async setTherapyTopicLibrarySelection(
    topicId: string,
    update: { status?: TherapyTopicSelectionStatus | null; notes?: string }
  ): Promise<TherapyTopicSelection & { topicId: string }> {
    try {
      const response = await apiClient.put(`/events/therapy-topics/library/${topicId}/selection`, update);
      return response.data?.selection as TherapyTopicSelection & { topicId: string };
    } catch (error: unknown) {
      console.error('Failed to update therapy topic library selection:', error);
      this.throwApiError(error, tr('更新失敗，請稍後再試', 'Couldn\'t update. Please try again in a moment'));
    }
  }

  // ----- 婚姻檢查 (Marriage Check-up) -----

  async getMarriageCheckup(): Promise<MarriageCheckup | null> {
    try {
      const response = await apiClient.get('/marriage-checkups');
      return (response.data.checkup as MarriageCheckup) ?? null;
    } catch (error: unknown) {
      console.error('Failed to load marriage checkup:', error);
      this.throwApiError(error, tr('無法載入婚姻檢查，請稍後再試', 'Couldn\'t load the relationship check-in. Please try again in a moment'));
    }
  }

  async startMarriageCheckup(): Promise<MarriageCheckup> {
    try {
      const response = await apiClient.post('/marriage-checkups');
      return response.data.checkup as MarriageCheckup;
    } catch (error: unknown) {
      console.error('Failed to start marriage checkup:', error);
      this.throwApiError(error, tr('無法開始婚姻檢查，請稍後再試', 'Couldn\'t start the relationship check-in. Please try again in a moment'));
    }
  }

  async submitMarriageCheckupResponse(
    id: string,
    answers: MarriageCheckupAnswers,
  ): Promise<MarriageCheckup> {
    try {
      const response = await apiClient.post(`/marriage-checkups/${id}/response`, { answers });
      return response.data.checkup as MarriageCheckup;
    } catch (error: unknown) {
      console.error('Failed to submit marriage checkup response:', error);
      this.throwApiError(error, tr('無法送出答案，請稍後再試', 'Couldn\'t send your answers. Please try again in a moment'));
    }
  }

  async getMarriageCheckupHistory(): Promise<MarriageCheckupHistoryItem[]> {
    try {
      const response = await apiClient.get('/marriage-checkups/history');
      return Array.isArray(response.data.checkups) ? response.data.checkups : [];
    } catch (error: unknown) {
      console.error('Failed to load marriage checkup history:', error);
      this.throwApiError(error, tr('無法載入歷史紀錄，請稍後再試', 'Couldn\'t load history. Please try again in a moment'));
    }
  }

  async getMarriageCheckupById(id: string): Promise<MarriageCheckup> {
    try {
      const response = await apiClient.get(`/marriage-checkups/${id}`);
      return response.data.checkup as MarriageCheckup;
    } catch (error: unknown) {
      console.error('Failed to load marriage checkup:', error);
      this.throwApiError(error, tr('無法載入婚姻檢查，請稍後再試', 'Couldn\'t load the relationship check-in. Please try again in a moment'));
    }
  }

  private transformEvent(data: unknown): EventRecord {
    const r = (data ?? {}) as {
      id?: string;
      couple_id?: string;
      created_by?: string;
      title?: string;
      summary?: string;
      detail?: string | null;
      emotions?: string[];
      tags?: string[];
      toxicity_flags?: string[];
      versions?: { neutral?: string; firm?: string; warm?: string };
      selected_version?: EventVersionKey | null;
      status?: EventStatus;
      is_private?: boolean;
      public_status?: 'private' | 'published';
      public_title?: string | null;
      resolve_requested_by?: string | null;
      resolve_requested_at?: string | null;
      resolved_at?: string | null;
      created_at?: string;
      updated_at?: string;
      content_edited_at?: string | null;
      unread_count?: number;
      last_message_preview?: string | null;
      translation_enabled?: boolean;
      therapy_note?: TherapyNote | null;
      closure_pending_me?: boolean;
      messages?: unknown[];
    };
    return {
      id: r.id || '',
      coupleId: r.couple_id || '',
      createdBy: r.created_by || '',
      title: r.title || '',
      summary: r.summary || '',
      detail: r.detail ?? null,
      emotions: r.emotions ?? [],
      tags: r.tags ?? [],
      toxicityFlags: r.toxicity_flags ?? [],
      versions: {
        neutral: r.versions?.neutral || '',
        firm: r.versions?.firm || '',
        warm: r.versions?.warm || '',
      },
      selectedVersion: r.selected_version ?? null,
      status: (r.status as EventStatus) || 'open',
      isPrivate: Boolean(r.is_private),
      publicStatus: r.public_status === 'published' ? 'published' : 'private',
      publicTitle: r.public_title ?? null,
      resolveRequestedBy: r.resolve_requested_by ?? null,
      resolveRequestedAt: r.resolve_requested_at ?? null,
      resolvedAt: r.resolved_at ?? null,
      createdAt: r.created_at || '',
      updatedAt: r.updated_at || '',
      contentEditedAt: r.content_edited_at ?? null,
      unreadCount: Number(r.unread_count) || 0,
      lastMessagePreview: r.last_message_preview ?? null,
      translationEnabled: r.translation_enabled === true,
      therapyNote: r.therapy_note ?? null,
      closurePendingMe: r.closure_pending_me,
      messages: Array.isArray(r.messages) ? r.messages.map((m) => this.transformEventMessage(m)) : [],
    };
  }

  private transformEventMessage(data: unknown): EventMessage {
    const r = (data ?? {}) as {
      id?: string;
      event_id?: string;
      sender_id?: string;
      content?: string;
      is_ai?: boolean;
      is_therapist?: boolean;
      ai_therapist?: string | null;
      facilitation?: MessageFacilitation | null;
      created_at?: string;
      read_at?: string | null;
      edited_at?: string | null;
      sophie_translation?: string | null;
      sophie_need?: string | null;
      sophie_companion?: string | null;
    };
    return {
      id: r.id || '',
      eventId: r.event_id || '',
      senderId: r.sender_id || '',
      content: r.content || '',
      isAi: r.is_ai === true,
      isTherapist: r.is_therapist === true,
      aiTherapist: r.ai_therapist ?? null,
      facilitation: r.facilitation ?? null,
      createdAt: r.created_at || '',
      readAt: r.read_at ?? null,
      editedAt: r.edited_at ?? null,
      sophieTranslation: r.sophie_translation ?? null,
      sophieNeed: r.sophie_need ?? null,
      sophieCompanion: r.sophie_companion ?? null,
    };
  }

  // Billing / premium passes
  async getBillingStatus(): Promise<BillingStatus> {
    try {
      const response = await apiClient.get('/billing/status');
      const d = response.data;
      return {
        tier: d.tier === 'premium' ? 'premium' : 'free',
        expiresAt: d.expires_at ?? null,
        hasCouple: Boolean(d.has_couple),
        plans: Array.isArray(d.plans) ? d.plans : [],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch billing status:', error);
      this.throwApiError(error, tr('無法取得訂閱狀態', 'Couldn\'t load your subscription status'));
    }
  }

  // Redeems a coupon code for a free Premium pass. Returns the granted days and
  // the couple's new expiry on success; throws an Error carrying `error_code`
  // (COUPON_INVALID / COUPON_EXPIRED / COUPON_EXHAUSTED / COUPON_ALREADY_REDEEMED
  // / NO_COMPLETE_COUPLE) so the caller can show a specific, actionable message.
  async redeemCoupon(code: string): Promise<{ days: number; expiresAt: string | null }> {
    try {
      const response = await apiClient.post('/billing/redeem-coupon', { code });
      return {
        days: Number(response.data?.days) || 0,
        expiresAt: response.data?.expires_at ?? null,
      };
    } catch (error: unknown) {
      console.error('Failed to redeem coupon:', error);
      this.throwApiError(error, tr('無法兌換優惠碼，請稍後再試', 'Couldn\'t redeem the promo code. Please try again in a moment'));
    }
  }

  // Creates an order and redirects the browser to the chosen gateway's hosted
  // checkout (ECPay or NewebPay). Resolves only if the redirect could not be
  // initiated (otherwise the page navigates away).
  async startCheckout(
    plan: BillingPlan['id'],
    provider: PaymentProvider = 'ecpay',
    receipt?: ReceiptDetails
  ): Promise<void> {
    try {
      const response = await apiClient.post('/billing/checkout', {
        plan,
        provider,
        // Omitted entirely when blank so the backend's optional validators
        // don't see empty strings.
        ...(receipt?.title?.trim() ? { receipt_title: receipt.title.trim() } : {}),
        ...(receipt?.taxId?.trim() ? { receipt_tax_id: receipt.taxId.trim() } : {}),
      });
      const { action_url, params } = response.data || {};
      if (!action_url || !params) {
        throw new Error(tr('付款資料異常，請稍後再試', 'The payment data looks wrong. Please try again in a moment'));
      }
      submitGatewayForm(action_url, params);
    } catch (error: unknown) {
      console.error('Failed to start checkout:', error);
      this.throwApiError(error, tr('無法建立付款，請稍後再試', 'Couldn\'t create the payment. Please try again in a moment'));
    }
  }

  // The signed-in user's own paid orders (Premium passes + therapist sessions)
  // and the electronic receipt issued for each.
  async getBillingOrders(): Promise<PaymentOrderRecord[]> {
    try {
      const response = await apiClient.get('/billing/orders');
      const rows = Array.isArray(response.data?.orders) ? response.data.orders : [];
      return rows.map((o: Record<string, unknown>) => ({
        orderNo: String(o.order_no ?? ''),
        source: o.source === 'session' ? 'session' : 'premium',
        itemLabel: String(o.item_label ?? ''),
        amount: Number(o.amount) || 0,
        status: String(o.status ?? ''),
        provider: (o.provider as PaymentProvider) ?? null,
        paymentMethod: (o.payment_method as string) ?? null,
        createdAt: String(o.created_at ?? ''),
        paidAt: (o.paid_at as string) ?? null,
        receiptNo: (o.receipt_no as string) ?? null,
        receiptIssuedAt: (o.receipt_issued_at as string) ?? null,
        invoiceNo: (o.invoice_no as string) ?? null,
      }));
    } catch (error: unknown) {
      console.error('Failed to fetch billing orders:', error);
      this.throwApiError(error, '無法取得購買紀錄，請稍後再試');
    }
  }

  // One issued receipt, for the printable view. Throws with error_code
  // RECEIPT_NOT_FOUND when the number doesn't belong to this buyer.
  async getReceipt(receiptNo: string): Promise<PaymentReceipt> {
    try {
      const response = await apiClient.get(`/billing/receipts/${encodeURIComponent(receiptNo)}`);
      const r = response.data?.receipt || {};
      return {
        receiptNo: String(r.receipt_no ?? ''),
        itemLabel: String(r.item_label ?? ''),
        amount: Number(r.amount) || 0,
        currency: String(r.currency ?? 'TWD'),
        provider: (r.provider as PaymentProvider) ?? null,
        tradeNo: r.trade_no ?? null,
        invoiceNo: r.invoice_no ?? null,
        buyerEmail: r.buyer_email ?? null,
        buyerName: r.buyer_name ?? null,
        buyerTitle: r.buyer_title ?? null,
        buyerTaxId: r.buyer_tax_id ?? null,
        issuedAt: String(r.issued_at ?? ''),
        sellerName: String(r.seller_name ?? 'Twogether'),
        sellerTaxId: r.seller_tax_id ?? null,
        sellerContact: String(r.seller_contact ?? ''),
      };
    } catch (error: unknown) {
      console.error('Failed to fetch receipt:', error);
      this.throwApiError(error, '無法取得收據，請稍後再試');
    }
  }

  // --- Human therapists (心理諮商師) ---

  async getTherapists(focus?: TherapistFocusArea): Promise<Therapist[]> {
    try {
      const response = await apiClient.get('/therapists', {
        params: focus ? { focus } : undefined,
      });
      return (response.data?.therapists || []) as Therapist[];
    } catch (error: unknown) {
      console.error('Failed to fetch therapists:', error);
      this.throwApiError(error, tr('無法取得諮商師列表', 'Couldn\'t load counselors'));
    }
  }

  async getTherapist(id: string): Promise<Therapist> {
    try {
      const response = await apiClient.get(`/therapists/${id}`);
      return response.data?.therapist as Therapist;
    } catch (error: unknown) {
      console.error('Failed to fetch therapist:', error);
      this.throwApiError(error, tr('無法取得諮商師資料', 'Couldn\'t load the counselor\'s details'));
    }
  }

  async applyAsTherapist(input: TherapistApplicationInput): Promise<{ id: string; status: string }> {
    try {
      const response = await apiClient.post('/therapists/apply', input);
      return response.data?.application;
    } catch (error: unknown) {
      console.error('Failed to submit therapist application:', error);
      this.throwApiError(error, tr('送出申請失敗，請稍後再試', 'Couldn\'t submit the application. Please try again in a moment'));
    }
  }

  // Self-service therapist profile (logged-in therapist).
  async getMyTherapistProfile(): Promise<OwnTherapistProfile | null> {
    try {
      const response = await apiClient.get('/therapists/me');
      return response.data?.therapist as OwnTherapistProfile;
    } catch (error: unknown) {
      // 404 just means "this user isn't a therapist" — return null, not throw.
      const code = (error as { response?: { status?: number } })?.response?.status;
      if (code === 404) return null;
      console.error('Failed to fetch own therapist profile:', error);
      this.throwApiError(error, tr('無法取得諮商師檔案', 'Couldn\'t load the counselor profile'));
    }
  }

  async updateMyTherapistProfile(input: TherapistProfileUpdate): Promise<OwnTherapistProfile> {
    try {
      const response = await apiClient.put('/therapists/me', input);
      return response.data?.therapist as OwnTherapistProfile;
    } catch (error: unknown) {
      console.error('Failed to update therapist profile:', error);
      this.throwApiError(error, tr('更新檔案失敗，請稍後再試', 'Couldn\'t update the profile. Please try again in a moment'));
    }
  }

  async addMyTherapistDocument(url: string): Promise<OwnTherapistProfile> {
    try {
      const response = await apiClient.post('/therapists/me/documents', { url });
      return response.data?.therapist as OwnTherapistProfile;
    } catch (error: unknown) {
      console.error('Failed to add therapist document:', error);
      this.throwApiError(error, tr('上傳文件失敗，請稍後再試', 'Couldn\'t upload the document. Please try again in a moment'));
    }
  }

  // Upload a therapist photo (kind='photo') or credential document
  // (kind='document'). Public endpoints (used by the no-login sign-up form too).
  async uploadTherapistAsset(file: File, kind: 'photo' | 'document'): Promise<string> {
    try {
      const form = new FormData();
      form.append(kind, file);
      const response = await apiClient.post(`/therapists/upload-${kind}`, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: uploadTimeoutFor([file]),
      });
      return response.data?.url as string;
    } catch (error: unknown) {
      console.error('Failed to upload therapist asset:', error);
      this.throwApiError(error, tr('上傳失敗，請稍後再試', 'Upload failed. Please try again in a moment'));
    }
  }

  async requestConsultation(therapistId: string, input: ConsultationRequestInput): Promise<{ id: string; status: string }> {
    try {
      const response = await apiClient.post(`/therapists/${therapistId}/consult`, input);
      return response.data?.consultation;
    } catch (error: unknown) {
      console.error('Failed to request consultation:', error);
      this.throwApiError(error, tr('預約失敗，請稍後再試', 'Couldn\'t book. Please try again in a moment'));
    }
  }

  async getMyConsultations(): Promise<TherapistConsultation[]> {
    try {
      const response = await apiClient.get('/therapists/consultations/mine');
      return (response.data?.consultations || []) as TherapistConsultation[];
    } catch (error: unknown) {
      console.error('Failed to fetch consultations:', error);
      this.throwApiError(error, tr('無法取得預約紀錄', 'Couldn\'t load bookings'));
    }
  }

  // --- 專屬心理師 (dedicated therapist) --------------------------------------

  // The caller's couple's current dedicated therapist (or null).
  async getDedicatedTherapist(): Promise<DedicatedTherapist | null> {
    try {
      const response = await apiClient.get('/therapists/dedicated');
      return (response.data?.dedicated ?? null) as DedicatedTherapist | null;
    } catch (error: unknown) {
      console.error('Failed to fetch dedicated therapist:', error);
      this.throwApiError(error, tr('無法取得專屬心理師資訊', 'Couldn\'t load dedicated therapist details'));
    }
  }

  // Set (or switch to) a dedicated therapist. canComment optionally grants the
  // therapist reply/message permission. Throws with error_code NO_COUPLE /
  // THERAPIST_NOT_AVAILABLE so the UI can show a specific reason.
  async setDedicatedTherapist(therapistId: string, canComment = false): Promise<DedicatedTherapist> {
    try {
      const response = await apiClient.post('/therapists/dedicated', { therapistId, canComment });
      return response.data?.dedicated as DedicatedTherapist;
    } catch (error: unknown) {
      console.error('Failed to set dedicated therapist:', error);
      this.throwApiError(error, tr('設定專屬心理師失敗，請稍後再試', 'Couldn\'t set the dedicated therapist. Please try again in a moment'));
    }
  }

  // Toggle the therapist's comment permission without re-selecting them.
  async updateDedicatedTherapistPermission(canComment: boolean): Promise<boolean> {
    try {
      const response = await apiClient.patch('/therapists/dedicated', { canComment });
      return response.data?.canComment === true;
    } catch (error: unknown) {
      console.error('Failed to update dedicated therapist permission:', error);
      this.throwApiError(error, tr('更新權限失敗，請稍後再試', 'Couldn\'t update permissions. Please try again in a moment'));
    }
  }

  async removeDedicatedTherapist(): Promise<void> {
    try {
      await apiClient.delete('/therapists/dedicated');
    } catch (error: unknown) {
      console.error('Failed to remove dedicated therapist:', error);
      this.throwApiError(error, tr('解除失敗，請稍後再試', 'Couldn\'t remove. Please try again in a moment'));
    }
  }

  // --- Therapist side: my client couples ------------------------------------

  async getTherapistClients(): Promise<TherapistClientCouple[]> {
    try {
      const response = await apiClient.get('/therapists/clients');
      return (response.data?.clients || []) as TherapistClientCouple[];
    } catch (error: unknown) {
      console.error('Failed to fetch therapist clients:', error);
      this.throwApiError(error, tr('無法取得個案列表', 'Couldn\'t load the client list'));
    }
  }

  async getClientWall(coupleId: string): Promise<{ posts: WallPost[]; canComment: boolean }> {
    try {
      const response = await apiClient.get(`/therapists/clients/${coupleId}/wall`);
      return {
        posts: (response.data?.wall_posts || []) as WallPost[],
        canComment: response.data?.canComment === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch client wall:', error);
      this.throwApiError(error, tr('無法取得牆內容', 'Couldn\'t load the wall'));
    }
  }

  async getClientWallReplies(
    coupleId: string,
    postId: string
  ): Promise<{ replies: WallReply[]; translationEnabled: boolean; canComment: boolean }> {
    try {
      const response = await apiClient.get(`/therapists/clients/${coupleId}/wall/${postId}/replies`);
      return {
        replies: (response.data?.replies || []) as WallReply[],
        translationEnabled: response.data?.translation_enabled === true,
        canComment: response.data?.canComment === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch client wall replies:', error);
      this.throwApiError(error, tr('無法取得回覆', 'Couldn\'t load replies'));
    }
  }

  async addClientWallReply(coupleId: string, postId: string, content: string): Promise<WallReply> {
    try {
      const response = await apiClient.post(`/therapists/clients/${coupleId}/wall/${postId}/replies`, { content });
      return response.data?.reply as WallReply;
    } catch (error: unknown) {
      console.error('Failed to add client wall reply:', error);
      this.throwApiError(error, tr('留言失敗，請稍後再試', 'Couldn\'t post your comment. Please try again in a moment'));
    }
  }

  async getClientEvents(coupleId: string): Promise<{ events: EventRecord[]; total: number; canComment: boolean }> {
    try {
      const response = await apiClient.get(`/therapists/clients/${coupleId}/events`);
      return {
        events: (response.data?.events || []).map((row: unknown) => this.transformEvent(row)),
        total: response.data?.total || 0,
        canComment: response.data?.canComment === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch client events:', error);
      this.throwApiError(error, tr('無法取得對話列表', 'Couldn\'t load conversations'));
    }
  }

  async getClientEventDetail(coupleId: string, eventId: string): Promise<{ event: EventRecord; canComment: boolean }> {
    try {
      const response = await apiClient.get(`/therapists/clients/${coupleId}/events/${eventId}`);
      return {
        event: this.transformEvent(response.data?.event),
        canComment: response.data?.canComment === true,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch client event detail:', error);
      this.throwApiError(error, tr('無法取得對話詳情', 'Couldn\'t load the conversation details'));
    }
  }

  // The dedicated therapist's read-only view of a client couple's latest 話題
  // 建議 (AI-generated + library), including the couple's own picks/notes.
  // Never triggers generation.
  async getClientTherapyTopics(coupleId: string): Promise<TherapistClientTopics> {
    try {
      const response = await apiClient.get(`/therapists/clients/${coupleId}/therapy-topics`);
      const d = response.data ?? {};
      return {
        topics: (d.topics ?? null) as TherapyTopics | null,
        period: (d.period ?? null) as TherapyTopicsPeriod | null,
        selections: (d.selections ?? {}) as Record<number, TherapyTopicSelection>,
        generatedAt: (d.generatedAt ?? null) as string | null,
        library: (d.library ?? []) as TherapyTopicLibraryEntry[],
        librarySelections: (d.librarySelections ?? {}) as Record<string, TherapyTopicSelection>,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch client therapy topics:', error);
      this.throwApiError(error, tr('無法取得話題建議', 'Couldn\'t load topic suggestions'));
    }
  }

  // The dedicated therapist's read-only view of a client couple's generated
  // 諮商摘要 snapshots (newest first). Never triggers generation.
  async getClientTherapySummaries(coupleId: string): Promise<TherapySummaryHistoryEntry[]> {
    try {
      const response = await apiClient.get(`/therapists/clients/${coupleId}/therapy-summaries`);
      return (response.data?.summaries ?? []) as TherapySummaryHistoryEntry[];
    } catch (error: unknown) {
      console.error('Failed to fetch client therapy summaries:', error);
      this.throwApiError(error, tr('無法取得諮商摘要', 'Couldn\'t load the counseling summary'));
    }
  }

  async addClientEventMessage(coupleId: string, eventId: string, content: string): Promise<EventMessage> {
    try {
      const response = await apiClient.post(`/therapists/clients/${coupleId}/events/${eventId}/messages`, { content });
      return this.transformEventMessage(response.data?.message);
    } catch (error: unknown) {
      console.error('Failed to add client event message:', error);
      this.throwApiError(error, tr('留言失敗，請稍後再試', 'Couldn\'t post your comment. Please try again in a moment'));
    }
  }

  // --- 專屬諮商空間 (shared by couple + therapist) --------------------------
  // coupleId given → the therapist's path for that client couple; omitted →
  // the caller's own couple. Every method throws with error_code preserved
  // (NO_DEDICATED_THERAPIST / NOT_DEDICATED_THERAPIST / NO_OPEN_SESSION …).

  private dedicatedSpaceBase(coupleId?: string): string {
    return coupleId ? `/therapists/clients/${coupleId}/space` : '/therapists/dedicated/space';
  }

  async getDedicatedSpace(coupleId?: string): Promise<DedicatedSpace> {
    try {
      const response = await apiClient.get(this.dedicatedSpaceBase(coupleId));
      const d = response.data ?? {};
      return {
        role: d.role === 'therapist' ? 'therapist' : 'couple',
        therapist: d.therapist ?? { displayName: '', title: null, photoUrl: null },
        messages: (d.messages ?? []) as DedicatedMessage[],
        agenda: (d.agenda ?? []) as DedicatedAgendaItem[],
        session: (d.session ?? null) as DedicatedSession | null,
        pastSessions: (d.pastSessions ?? []) as DedicatedPastSession[],
        sessionCount: Number(d.sessionCount) || 0,
        topics: (d.topics ?? []) as DedicatedSpaceTopic[],
        summaries: (d.summaries ?? []) as TherapySummaryHistoryEntry[],
      };
    } catch (error: unknown) {
      console.error('Failed to load dedicated space:', error);
      this.throwApiError(error, tr('無法載入諮商空間，請重新整理頁面後再試', 'Couldn\'t load the counseling space. Please refresh and try again'));
    }
  }

  async sendDedicatedMessage(content: string, coupleId?: string): Promise<DedicatedMessage> {
    try {
      const response = await apiClient.post(`${this.dedicatedSpaceBase(coupleId)}/messages`, { content });
      return response.data?.message as DedicatedMessage;
    } catch (error: unknown) {
      console.error('Failed to send dedicated message:', error);
      this.throwApiError(error, tr('訊息沒有送出，請檢查網路後再傳一次', 'Your message wasn\'t sent. Check your connection and try again'));
    }
  }

  async addDedicatedAgendaItem(
    input: { content: string; source?: DedicatedAgendaSource; sourceMessageId?: string; sourceRef?: string },
    coupleId?: string
  ): Promise<{ item: DedicatedAgendaItem; duplicate: boolean }> {
    try {
      const response = await apiClient.post(`${this.dedicatedSpaceBase(coupleId)}/agenda`, input);
      return { item: response.data?.item as DedicatedAgendaItem, duplicate: response.data?.duplicate === true };
    } catch (error: unknown) {
      console.error('Failed to add agenda item:', error);
      this.throwApiError(error, tr('沒能加入「下次要談」，請稍後再試一次', 'Couldn\'t add it to "Next time". Please try again in a moment'));
    }
  }

  async updateDedicatedAgendaItem(
    itemId: string,
    update: { status?: 'open' | 'discussed'; content?: string },
    coupleId?: string
  ): Promise<DedicatedAgendaItem> {
    try {
      const response = await apiClient.patch(`${this.dedicatedSpaceBase(coupleId)}/agenda/${itemId}`, update);
      return response.data?.item as DedicatedAgendaItem;
    } catch (error: unknown) {
      console.error('Failed to update agenda item:', error);
      this.throwApiError(error, tr('更新失敗，請稍後再試一次', 'Couldn\'t update. Please try again in a moment'));
    }
  }

  async deleteDedicatedAgendaItem(itemId: string, coupleId?: string): Promise<void> {
    try {
      await apiClient.delete(`${this.dedicatedSpaceBase(coupleId)}/agenda/${itemId}`);
    } catch (error: unknown) {
      console.error('Failed to delete agenda item:', error);
      this.throwApiError(error, tr('刪除失敗，請稍後再試一次', 'Couldn\'t delete. Please try again in a moment'));
    }
  }

  async startDedicatedSession(coupleId?: string): Promise<DedicatedSession> {
    try {
      const response = await apiClient.post(`${this.dedicatedSpaceBase(coupleId)}/session`);
      return response.data?.session as DedicatedSession;
    } catch (error: unknown) {
      console.error('Failed to start dedicated session:', error);
      this.throwApiError(error, tr('沒能開始這次諮商紀錄，請稍後再試一次', 'Couldn\'t start this session\'s notes. Please try again in a moment'));
    }
  }

  async saveDedicatedSessionNotes(notes: string, coupleId?: string): Promise<DedicatedSession> {
    try {
      const response = await apiClient.patch(`${this.dedicatedSpaceBase(coupleId)}/session`, { notes });
      return response.data?.session as DedicatedSession;
    } catch (error: unknown) {
      console.error('Failed to save session notes:', error);
      this.throwApiError(error, tr('摘要沒有存到，請檢查網路後再試一次（內容還留在畫面上）', 'Your notes weren\'t saved. Check your connection and try again (your text is still on screen)'));
    }
  }

  async appendMessageToDedicatedSession(
    messageId: string,
    coupleId?: string
  ): Promise<{ session: DedicatedSession; startedSession: boolean }> {
    try {
      const response = await apiClient.post(`${this.dedicatedSpaceBase(coupleId)}/session/append`, { messageId });
      return { session: response.data?.session as DedicatedSession, startedSession: response.data?.startedSession === true };
    } catch (error: unknown) {
      console.error('Failed to append message to session:', error);
      this.throwApiError(error, tr('沒能加進摘要，請稍後再試一次', 'Couldn\'t add it to the notes. Please try again in a moment'));
    }
  }

  async endDedicatedSession(coupleId?: string): Promise<void> {
    try {
      await apiClient.post(`${this.dedicatedSpaceBase(coupleId)}/session/end`);
    } catch (error: unknown) {
      console.error('Failed to end dedicated session:', error);
      this.throwApiError(error, tr('沒能結束這次諮商，請稍後再試一次', 'Couldn\'t end this session. Please try again in a moment'));
    }
  }

  async getConsultationMessages(consultationId: string): Promise<ConsultationThread> {
    try {
      const response = await apiClient.get(`/therapists/consultations/${consultationId}/messages`);
      const d = response.data || {};
      return {
        role: d.role,
        therapistName: d.therapistName,
        currentUserId: d.currentUserId,
        publicStatus: d.publicStatus,
        publicTitle: d.publicTitle,
        messages: (d.messages || []) as ConsultationMessage[],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch consultation messages:', error);
      this.throwApiError(error, tr('無法載入訊息', 'Couldn\'t load messages'));
    }
  }

  async postConsultationMessage(consultationId: string, body: string, eventId?: string): Promise<void> {
    try {
      await apiClient.post(`/therapists/consultations/${consultationId}/messages`, {
        body,
        eventId: eventId || undefined,
      });
    } catch (error: unknown) {
      console.error('Failed to post consultation message:', error);
      this.throwApiError(error, tr('送出訊息失敗', 'Couldn\'t send the message'));
    }
  }

  // --- 公開問答 (Public Q&A) ---

  // Propose publishing a consultation chat. The other party must approve.
  async requestPublishConsultation(consultationId: string, title: string): Promise<{ publicStatus: ConsultationPublicStatus; message: string }> {
    try {
      const response = await apiClient.post(`/therapists/consultations/${consultationId}/publish-request`, { title });
      return { publicStatus: response.data?.publicStatus, message: response.data?.message };
    } catch (error: unknown) {
      console.error('Failed to request publish:', error);
      this.throwApiError(error, tr('提議公開失敗，請稍後再試', 'Couldn\'t propose publishing. Please try again in a moment'));
    }
  }

  // Consent to a pending publish proposal (must be the other party).
  async approvePublishConsultation(consultationId: string): Promise<{ publicStatus: ConsultationPublicStatus; message: string }> {
    try {
      const response = await apiClient.post(`/therapists/consultations/${consultationId}/publish-approve`);
      return { publicStatus: response.data?.publicStatus, message: response.data?.message };
    } catch (error: unknown) {
      console.error('Failed to approve publish:', error);
      this.throwApiError(error, tr('同意公開失敗，請稍後再試', 'Couldn\'t agree to publish. Please try again in a moment'));
    }
  }

  // Pull a pending/published consultation back to private.
  async withdrawPublishConsultation(consultationId: string): Promise<{ publicStatus: ConsultationPublicStatus; message: string }> {
    try {
      const response = await apiClient.post(`/therapists/consultations/${consultationId}/publish-withdraw`);
      return { publicStatus: response.data?.publicStatus, message: response.data?.message };
    } catch (error: unknown) {
      console.error('Failed to withdraw publish:', error);
      this.throwApiError(error, tr('取消公開失敗，請稍後再試', 'Couldn\'t unpublish. Please try again in a moment'));
    }
  }

  // Public read-only browse of published Q&A threads.
  async getPublicQa(focus?: TherapistFocusArea, page = 1): Promise<PublicQaListResult> {
    try {
      const response = await apiClient.get('/therapists/qa', {
        params: { ...(focus ? { focus } : {}), page },
      });
      const d = response.data || {};
      return { page: d.page || page, hasMore: Boolean(d.hasMore), threads: (d.threads || []) as PublicQaThreadSummary[] };
    } catch (error: unknown) {
      console.error('Failed to fetch public Q&A:', error);
      this.throwApiError(error, tr('無法取得公開問答列表', 'Couldn\'t load public Q&A'));
    }
  }

  async getPublicQaThread(id: string, source: PublicQaSource = 'consultation'): Promise<PublicQaThread> {
    try {
      const response = await apiClient.get(`/therapists/qa/${id}`, {
        params: source === 'consultation' ? {} : { source },
      });
      return response.data?.thread as PublicQaThread;
    } catch (error: unknown) {
      console.error('Failed to fetch public Q&A thread:', error);
      this.throwApiError(error, tr('無法載入公開問答', 'Couldn\'t load this public Q&A'));
    }
  }

  // Turn a private (solo) conversation into a shared one so the partner can see
  // it — step 1 of the two-stage share flow (private → shared → 公開問答).
  async shareEventWithPartner(eventId: string): Promise<EventRecord> {
    try {
      const response = await apiClient.post(`/events/${eventId}/share-with-partner`);
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to share event with partner:', error);
      this.throwApiError(error, tr('分享失敗，請稍後再試', 'Couldn\'t share. Please try again in a moment'));
    }
  }

  // 提醒對方回覆: in-app (+ LINE / email) nudge that opens this exact thread.
  // Throws with error_code NUDGE_COOLDOWN / NUDGE_PRIVATE_EVENT / NUDGE_NO_PARTNER.
  async nudgePartnerOnEvent(eventId: string): Promise<string> {
    try {
      const response = await apiClient.post(`/events/${eventId}/nudge`);
      return response.data.message || tr('已提醒伴侶', 'Reminder sent');
    } catch (error: unknown) {
      console.error('Failed to nudge partner on event:', error);
      this.throwApiError(error, tr('提醒沒送出，請稍後再試；也可以複製連結用 LINE 傳給伴侶。', 'The reminder didn\'t go through. Try again later, or copy the link and send it to your partner on LINE.'));
    }
  }

  // Share / un-share a conflict event into 公開問答.
  async publishEvent(eventId: string, title?: string): Promise<EventRecord> {
    try {
      const response = await apiClient.post(`/events/${eventId}/publish`, title ? { title } : {});
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to publish event:', error);
      this.throwApiError(error, tr('公開失敗，請稍後再試', 'Couldn\'t publish. Please try again in a moment'));
    }
  }

  async unpublishEvent(eventId: string): Promise<EventRecord> {
    try {
      const response = await apiClient.post(`/events/${eventId}/unpublish`);
      return this.transformEvent(response.data.event);
    } catch (error: unknown) {
      console.error('Failed to unpublish event:', error);
      this.throwApiError(error, tr('取消公開失敗，請稍後再試', 'Couldn\'t unpublish. Please try again in a moment'));
    }
  }

  // Share / un-share a wall thread into 公開問答.
  async publishWallPost(postId: string, title?: string): Promise<void> {
    try {
      await apiClient.post(`/wall/${postId}/publish`, title ? { title } : {});
    } catch (error: unknown) {
      console.error('Failed to publish wall post:', error);
      this.throwApiError(error, tr('公開失敗，請稍後再試', 'Couldn\'t publish. Please try again in a moment'));
    }
  }

  async unpublishWallPost(postId: string): Promise<void> {
    try {
      await apiClient.post(`/wall/${postId}/unpublish`);
    } catch (error: unknown) {
      console.error('Failed to unpublish wall post:', error);
      this.throwApiError(error, tr('取消公開失敗，請稍後再試', 'Couldn\'t unpublish. Please try again in a moment'));
    }
  }

  // Toggle a "helpful" vote. Returns the new state + count.
  async votePublicQa(id: string): Promise<{ voted: boolean; helpfulCount: number }> {
    try {
      const response = await apiClient.post(`/therapists/qa/${id}/vote`);
      return { voted: Boolean(response.data?.voted), helpfulCount: response.data?.helpfulCount ?? 0 };
    } catch (error: unknown) {
      console.error('Failed to vote public Q&A:', error);
      this.throwApiError(error, tr('操作失敗，請稍後再試', 'Something went wrong. Please try again in a moment'));
    }
  }

  // --- Therapist reviews (客戶評價) ---

  async getTherapistReviews(therapistId: string): Promise<TherapistReviewsResult> {
    try {
      const response = await apiClient.get(`/therapists/${therapistId}/reviews`);
      const d = response.data || {};
      return {
        summary: d.summary || { count: 0, avgRating: null },
        canReview: Boolean(d.canReview),
        alreadyReviewed: Boolean(d.alreadyReviewed),
        reviews: (d.reviews || []) as TherapistReview[],
      };
    } catch (error: unknown) {
      console.error('Failed to fetch therapist reviews:', error);
      this.throwApiError(error, tr('無法取得評價', 'Couldn\'t load reviews'));
    }
  }

  async submitTherapistReview(
    therapistId: string,
    input: { body: string; rating?: number | null; displayName?: string },
  ): Promise<{ message: string }> {
    try {
      const response = await apiClient.post(`/therapists/${therapistId}/reviews`, input);
      return { message: response.data?.message || tr('感謝你的評價！', 'Thanks for your review!') };
    } catch (error: unknown) {
      console.error('Failed to submit therapist review:', error);
      this.throwApiError(error, tr('送出評價失敗，請稍後再試', 'Couldn\'t submit your review. Please try again in a moment'));
    }
  }

  // --- Paid video sessions (視訊諮商) ---

  // Book a paid session (off a free chat), then call paySession to charge it.
  async bookVideoSession(
    therapistId: string,
    input: { message?: string; preferredTime?: string; sourceConsultationId?: string },
  ): Promise<{ id: string; priceTwd: number }> {
    try {
      const response = await apiClient.post(`/therapists/${therapistId}/book-video`, input);
      const c = response.data?.consultation || {};
      return { id: c.id, priceTwd: c.priceTwd };
    } catch (error: unknown) {
      console.error('Failed to book video session:', error);
      this.throwApiError(error, tr('預約失敗，請稍後再試', 'Couldn\'t book. Please try again in a moment'));
    }
  }

  // Start checkout for a booked session; redirects the browser on success.
  async paySession(consultationId: string, provider: PaymentProvider = 'ecpay'): Promise<void> {
    try {
      const response = await apiClient.post(`/therapists/consultations/${consultationId}/pay`, { provider });
      const { action_url, params } = response.data || {};
      if (!action_url || !params) throw new Error(tr('付款資料異常，請稍後再試', 'The payment data looks wrong. Please try again in a moment'));
      submitGatewayForm(action_url, params);
    } catch (error: unknown) {
      console.error('Failed to start session payment:', error);
      this.throwApiError(error, tr('無法建立付款，請稍後再試', 'Couldn\'t create the payment. Please try again in a moment'));
    }
  }

  // Therapist responds to a booking: accept / decline / complete / no_show.
  async respondConsultation(
    consultationId: string,
    action: 'accept' | 'decline' | 'complete' | 'no_show',
    note?: string,
  ): Promise<void> {
    try {
      await apiClient.post(`/therapists/consultations/${consultationId}/respond`, { action, note });
    } catch (error: unknown) {
      console.error('Failed to respond to consultation:', error);
      this.throwApiError(error, tr('回覆預約失敗，請稍後再試', 'Couldn\'t respond to the booking. Please try again in a moment'));
    }
  }

  // Therapist sets the third-party meeting link (after accepting).
  async setMeetingLink(consultationId: string, provider: MeetingProvider, url: string): Promise<void> {
    try {
      await apiClient.post(`/therapists/consultations/${consultationId}/meeting-link`, { provider, url });
    } catch (error: unknown) {
      console.error('Failed to set meeting link:', error);
      this.throwApiError(error, tr('設定會議連結失敗，請稍後再試', 'Couldn\'t set the meeting link. Please try again in a moment'));
    }
  }

  async getMyEarnings(): Promise<TherapistEarnings> {
    try {
      const response = await apiClient.get('/therapists/me/earnings');
      return response.data?.earnings as TherapistEarnings;
    } catch (error: unknown) {
      console.error('Failed to fetch earnings:', error);
      this.throwApiError(error, tr('無法取得收入資料', 'Couldn\'t load earnings data'));
    }
  }

  // --- Sophie 衝突即時介入 (Conflict Intervention) -------------------------
  // Send a message. The backend detects the emotion level and decides whether to
  // deliver immediately (Level 0/1 or force) or hold it for intervention.
  async sendConflictMessage(
    content: string,
    opts: { eventId?: string; force?: boolean } = {},
  ): Promise<ConflictSendResult> {
    try {
      const response = await apiClient.post('/conflict/messages', {
        content,
        force: opts.force === true,
        event_id: opts.eventId,
      });
      const d = response.data ?? {};
      return {
        delivered: d.delivered === true,
        held: d.held === true,
        safety: d.safety === true,
        level: (d.level ?? 0) as 0 | 1 | 2 | 3,
        gentle_nudge: d.gentle_nudge ?? null,
        pause: d.pause,
        core_question: d.core_question,
        core_options: Array.isArray(d.core_options) ? d.core_options : undefined,
        agency: d.agency,
        safety_copy: d.safety_copy,
        intervention: toConflictIntervention(d.intervention),
      };
    } catch (error: unknown) {
      console.error('Failed to send conflict message:', error);
      this.throwApiError(error, tr('Sophie 暫時無法處理這則訊息，請稍後再試', 'Sophie can\'t handle this message right now. Please try again in a moment'));
    }
  }

  // The sender's one in-flight held message, so a refresh can resume the pause.
  async getActiveConflictIntervention(eventId?: string): Promise<ConflictActiveResult> {
    try {
      const response = await apiClient.get('/conflict/active', {
        params: eventId ? { event_id: eventId } : undefined,
      });
      const d = response.data ?? {};
      return {
        intervention: d.intervention ? toConflictIntervention(d.intervention) : null,
        pause: d.pause,
        core_question: d.core_question,
        core_options: Array.isArray(d.core_options) ? d.core_options : undefined,
        agency: d.agency,
        safety: d.safety === true,
        safety_copy: d.safety_copy ?? null,
      };
    } catch (error: unknown) {
      console.error('Failed to load active intervention:', error);
      this.throwApiError(error, tr('無法載入進行中的對話', 'Couldn\'t load the conversation in progress'));
    }
  }

  // Answer the core question → Sophie's emotional translation. LLM-backed, so it
  // MUST carry AI_TIMEOUT (CLAUDE.md): the 15s default would abort a call the
  // server is still completing and surface a false 連線逾時.
  async answerConflictIntervention(
    id: string,
    emotionKey: string,
    ownText?: string,
  ): Promise<ConflictAnswerResult> {
    try {
      const response = await apiClient.post(
        `/conflict/${id}/answer`,
        { emotion_key: emotionKey, own_text: ownText },
        // AI_TIMEOUT: this is an LLM call (see CLAUDE.md). skipBillingRedirect:
        // the user is mid-intervention with a held message — a daily-quota 429
        // must NOT hijack them to the paywall and lose the flow; the caller
        // surfaces it as a warning and keeps 直接讓TA看到原話 available.
        { timeout: AI_TIMEOUT, skipBillingRedirect: true },
      );
      const d = response.data ?? {};
      const t = d.translation ?? {};
      return {
        intervention: toConflictIntervention(d.intervention),
        translation: {
          rewrite: t.rewrite ?? null,
          need: t.need ?? null,
          emotions: Array.isArray(t.emotions) ? t.emotions : [],
          partnerHears: t.partnerHears
            ? { misread: t.partnerHears.misread || '', real: t.partnerHears.real || '' }
            : null,
        },
      };
    } catch (error: unknown) {
      console.error('Failed to answer intervention:', error);
      this.throwApiError(error, tr('Sophie 暫時無法整理這段話，請稍後再試', 'Sophie can\'t put this together right now. Please try again in a moment'));
    }
  }

  // Record the retaliation / agency choice (Sophie's highest-level branch). No
  // message is sent — the caller routes to /answer or /release next.
  async recordConflictAgency(
    id: string,
    intent: 'fight' | 'stop' | 'be_understood',
    goal?: 'hurt' | 'understand',
  ): Promise<ConflictIntervention> {
    try {
      const response = await apiClient.post(`/conflict/${id}/agency`, { intent, goal });
      return toConflictIntervention(response.data?.intervention);
    } catch (error: unknown) {
      console.error('Failed to record agency:', error);
      this.throwApiError(error, tr('Sophie 暫時無法處理，請稍後再試', 'Sophie can\'t handle this right now. Please try again in a moment'));
    }
  }

  // Confirm / edit / reject the translation. Never replaces the original words.
  async confirmConflictTranslation(
    id: string,
    confirmed: boolean,
    editedTranslation?: string,
  ): Promise<ConflictIntervention> {
    try {
      const response = await apiClient.post(`/conflict/${id}/confirm`, {
        confirmed,
        edited_translation: editedTranslation,
      });
      return toConflictIntervention(response.data?.intervention);
    } catch (error: unknown) {
      console.error('Failed to confirm translation:', error);
      this.throwApiError(error, tr('無法儲存，請稍後再試', 'Couldn\'t save. Please try again in a moment'));
    }
  }

  // Release the original (+ translation) to the partner. Works from any held
  // state, so "直接讓他看到原話" (never-silence) is the same call.
  async releaseConflictIntervention(id: string): Promise<ConflictIntervention> {
    try {
      const response = await apiClient.post(`/conflict/${id}/release`, {});
      return toConflictIntervention(response.data?.intervention);
    } catch (error: unknown) {
      console.error('Failed to release intervention:', error);
      this.throwApiError(error, tr('無法送出，請稍後再試', 'Couldn\'t send. Please try again in a moment'));
    }
  }

  // The recipient's released messages (original words + Sophie's lens).
  async getConflictInbox(): Promise<ConflictIntervention[]> {
    try {
      const response = await apiClient.get('/conflict/inbox');
      const items = response.data?.items;
      return Array.isArray(items) ? items.map(toConflictIntervention) : [];
    } catch (error: unknown) {
      console.error('Failed to load conflict inbox:', error);
      this.throwApiError(error, tr('無法載入收件匣', 'Couldn\'t load the inbox'));
    }
  }

  async markConflictRead(id: string): Promise<ConflictIntervention> {
    try {
      const response = await apiClient.post(`/conflict/${id}/read`, {});
      return toConflictIntervention(response.data?.intervention);
    } catch (error: unknown) {
      console.error('Failed to mark conflict read:', error);
      this.throwApiError(error, tr('無法更新狀態', 'Couldn\'t update the status'));
    }
  }

  // Recipient's acknowledgement (§14): "did you hear what TA wanted?" — not a
  // verdict on who is right.
  async respondConflictUnderstood(id: string, understood: boolean): Promise<ConflictIntervention> {
    try {
      const response = await apiClient.post(`/conflict/${id}/understood`, { understood });
      return toConflictIntervention(response.data?.intervention);
    } catch (error: unknown) {
      console.error('Failed to respond understood:', error);
      this.throwApiError(error, tr('無法送出回應', 'Couldn\'t send the response'));
    }
  }
}

export const apiService = new ApiService();
export default apiService;

// Export types for external use
export type {
  IntimacyRequest,
  CreateIntimacyRequestRequest,
  RespondToIntimacyRequestRequest,
  AlternativePlan,
  AlternativePlanInput,
  AlternativePlanSampleData,
  AlternativePlanStatus,
  NegotiationResponse,
  IntimacyTemplate,
  RoleplayMessageLevel,
  RoleplayMessageSuggestion,
  GenerateRoleplayMessagesInput,
  RoleplayMessagesResult,
  RoleplayMessageFeedbackInput,
  AlternativeIntimacyOption,
  AlternativeIntimacyOptionsGrouped,
  Notification,
  IntimacyRequestPeriodStats,
  IntimacyRequestStats,
  IntimacyRequestNudge,
  IntimacyRequestStatsResponse,
}
