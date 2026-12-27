// Pure helpers for the 親密邀請紀錄 (Intimacy Requests History) view:
// - Compact 30-day dashboard metrics with meaningful acceptance rate
// - Warm, non-KPI relationship review (dates this month, latest shared experience,
//   yearly special memories, and recent mutual initiation pulse)
// - Search, status filter, and sort utilities for the invitation list

import type { IntimacyRequest, IntimacyRequestStats } from '../services/api';
import { formatYmdInTz } from './datetime';
import { isAwaitingResponse, isNegotiation } from '../components/intimacyStatus';

export interface WarmthRecordInput {
  date: string; // YYYY-MM-DD (viewer's tz)
  time?: string; // HH:mm
  description?: string;
  notes?: string;
  location?: string;
  roleplayScript?: string;
  activityType?: string;
  timestamp?: string;
}

export interface DashboardMetrics {
  accepted: number;
  pending: number;
  declined: number;
  total: number;
  replied: number;
  /** Percentage 0–100 calculated as accepted / (accepted + declined), or null when no replies yet. */
  acceptanceRate: number | null;
}

export interface LatestExperience {
  title: string;
  dateYmd: string;
  isoTimestamp?: string;
  kind: 'record' | 'invitation';
}

export type RecentInitiativeTone = 'mutual' | 'me_only' | 'partner_only' | 'quiet';

export interface RelationshipWarmth {
  /** Number of intimate dates / shared moments completed in the current calendar month. */
  datesThisMonth: number;
  /** Most recent shared experience across intimate records and accepted invitations. */
  latestExperience: LatestExperience | null;
  /** Number of special memories accumulated in the current calendar year. */
  memoriesThisYear: number;
  /** Non-KPI pulse of whether both partners have initiated invitations in the last 30 days. */
  recentInitiative: {
    tone: RecentInitiativeTone;
    meInitiated: boolean;
    partnerInitiated: boolean;
  };
}

export type StatusFilter = 'all' | 'pending' | 'accepted' | 'declined';
export type SortOption = 'newest' | 'oldest' | 'scheduled';

const DAY_MS = 86_400_000;

export function computeDashboardMetrics(stats: IntimacyRequestStats | null): DashboardMetrics {
  const month = stats?.month ?? { accepted: 0, rejected: 0, unanswered: 0 };
  const accepted = Math.max(0, month.accepted || 0);
  const pending = Math.max(0, month.unanswered || 0);
  const declined = Math.max(0, month.rejected || 0);
  const total = accepted + pending + declined;
  const replied = accepted + declined;
  const acceptanceRate = replied > 0 ? Math.round((accepted / replied) * 100) : null;

  return {
    accepted,
    pending,
    declined,
    total,
    replied,
    acceptanceRate,
  };
}

function truncateText(raw: string, maxLen = 28): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trim()}…`;
}

function resolveDirection(
  it: IntimacyRequest,
  meId: string,
  meNickname: string,
): 'sent' | 'received' | null {
  if (it.direction === 'sent' || it.direction === 'received') return it.direction;
  if (meId && it.senderId === meId) return 'sent';
  if (meId && it.receiverId === meId) return 'received';
  if (meNickname && it.senderNickname === meNickname) return 'sent';
  if (meNickname && it.receiverNickname === meNickname) return 'received';
  return null;
}

function invitationEventIso(it: IntimacyRequest): string {
  return it.scheduledTime || it.respondedAt || it.createdAt;
}

function recordSortKey(r: WarmthRecordInput): string {
  const t = r.time && /^\d{2}:\d{2}/.test(r.time) ? r.time.slice(0, 5) : '00:00';
  return `${r.date}T${t}`;
}

function describeRecord(r: WarmthRecordInput): string {
  if (r.roleplayScript?.trim()) return `🎭 ${truncateText(r.roleplayScript, 24)}`;
  if (r.description?.trim()) return truncateText(r.description, 28);
  if (r.notes?.trim()) return truncateText(r.notes, 28);
  if (r.location?.trim()) return truncateText(r.location, 24);
  return '';
}

function describeInvitation(it: IntimacyRequest): string {
  if (it.scriptTitle?.trim()) return `🎭 ${truncateText(it.scriptTitle, 24)}`;
  if (it.messageContent?.trim()) return truncateText(it.messageContent, 28);
  return '';
}

/**
 * Computes the 4 warm, non-KPI relationship review reflections from the couple's
 * recorded intimate moments and invitation history.
 */
export function computeRelationshipWarmth(params: {
  items: IntimacyRequest[];
  records: WarmthRecordInput[];
  meId: string;
  meNickname: string;
  tz: string;
  now?: number;
}): RelationshipWarmth {
  const { items, records, meId, meNickname, tz, now = Date.now() } = params;
  const todayYmd = formatYmdInTz(new Date(now), tz);
  const currentYear = todayYmd.slice(0, 4);
  const currentMonth = todayYmd.slice(0, 7);

  // Accepted / completed intimate invitations (excluding negotiation chats).
  const acceptedInvites = items.filter(
    (it) =>
      !isNegotiation(it.requestType) &&
      (it.status === 'accepted' || it.status === 'completed'),
  );

  // Dates covered by explicit intimate records so accepted invites on the same
  // day aren't double-counted.
  const recordedDays = new Set<string>();
  let recordsThisMonth = 0;
  let recordsThisYear = 0;

  for (const r of records) {
    if (!r.date) continue;
    recordedDays.add(r.date);
    if (r.date.startsWith(currentMonth)) recordsThisMonth += 1;
    if (r.date.startsWith(currentYear)) recordsThisYear += 1;
  }

  // Count completed/accepted invitations that happened on dates not already
  // logged as an intimate record, avoiding future scheduled dates that haven't
  // occurred yet when counting "completed dates".
  const extraMonthDays = new Set<string>();
  const extraYearDays = new Set<string>();

  for (const it of acceptedInvites) {
    const eventIso = invitationEventIso(it);
    const eventTs = Date.parse(eventIso);
    const eventYmd = formatYmdInTz(eventIso, tz);
    if (!eventYmd) continue;

    // A scheduled date in the future hasn't been completed yet.
    const isPastOrToday =
      !it.scheduledTime || (Number.isFinite(eventTs) && eventTs <= now) || eventYmd <= todayYmd;

    if (isPastOrToday && !recordedDays.has(eventYmd)) {
      if (eventYmd.startsWith(currentMonth)) extraMonthDays.add(eventYmd);
      if (eventYmd.startsWith(currentYear)) extraYearDays.add(eventYmd);
    }
  }

  const datesThisMonth = recordsThisMonth + extraMonthDays.size;
  const memoriesThisYear = recordsThisYear + extraYearDays.size;

  // Most recent shared experience across intimate records and past/accepted invitations.
  type Candidate = { sortKey: string; experience: LatestExperience };
  const candidates: Candidate[] = [];

  for (const r of records) {
    if (!r.date) continue;
    candidates.push({
      sortKey: recordSortKey(r),
      experience: {
        title: describeRecord(r),
        dateYmd: r.date,
        isoTimestamp: r.timestamp,
        kind: 'record',
      },
    });
  }

  for (const it of acceptedInvites) {
    const eventIso = invitationEventIso(it);
    const eventYmd = formatYmdInTz(eventIso, tz);
    if (!eventYmd) continue;
    const eventTs = Date.parse(eventIso);
    const isPastOrToday =
      !it.scheduledTime || (Number.isFinite(eventTs) && eventTs <= now) || eventYmd <= todayYmd;
    if (!isPastOrToday) continue;
    const timePart = Number.isFinite(eventTs)
      ? new Intl.DateTimeFormat('en-GB', {
          timeZone: tz,
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(eventTs))
      : '00:00';
    candidates.push({
      sortKey: `${eventYmd}T${timePart}`,
      experience: {
        title: describeInvitation(it),
        dateYmd: eventYmd,
        isoTimestamp: eventIso,
        kind: 'invitation',
      },
    });
  }

  candidates.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
  const latestExperience = candidates[0]?.experience ?? null;

  // Recent 30-day initiation pulse (non-KPI: simply whether each person has
  // reached out in the past 30 days, without comparing scores).
  const thirtyDaysAgo = now - 30 * DAY_MS;
  let meInitiated = false;
  let partnerInitiated = false;

  for (const it of items) {
    const createdTs = Date.parse(it.createdAt);
    if (!Number.isFinite(createdTs) || createdTs < thirtyDaysAgo) continue;
    const dir = resolveDirection(it, meId, meNickname);
    if (dir === 'sent') meInitiated = true;
    else if (dir === 'received') partnerInitiated = true;
  }

  let tone: RecentInitiativeTone = 'quiet';
  if (meInitiated && partnerInitiated) tone = 'mutual';
  else if (meInitiated) tone = 'me_only';
  else if (partnerInitiated) tone = 'partner_only';

  return {
    datesThisMonth,
    latestExperience,
    memoriesThisYear,
    recentInitiative: {
      tone,
      meInitiated,
      partnerInitiated,
    },
  };
}

export function matchesStatusFilter(item: IntimacyRequest, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'pending') return isAwaitingResponse(item.status, item.requestType);
  if (filter === 'accepted') return item.status === 'accepted' || item.status === 'completed';
  if (filter === 'declined') return item.status === 'rejected' || item.status === 'declined';
  return true;
}

export function filterAndSortRequests(
  items: IntimacyRequest[],
  options: {
    query: string;
    statusFilter: StatusFilter;
    sortBy: SortOption;
  },
): IntimacyRequest[] {
  const { query, statusFilter, sortBy } = options;
  const q = query.trim().toLowerCase();

  const filtered = items.filter((it) => {
    if (!matchesStatusFilter(it, statusFilter)) return false;
    if (!q) return true;
    const haystack = [
      it.messageContent,
      it.scriptTitle,
      it.scriptScenario,
      it.responseMessage,
      it.alternativeContent,
      it.senderNickname,
      it.receiverNickname,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (sortBy === 'oldest') {
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    }
    if (sortBy === 'scheduled') {
      const aHas = Boolean(a.scheduledTime);
      const bHas = Boolean(b.scheduledTime);
      if (aHas && !bHas) return -1;
      if (!aHas && bHas) return 1;
      if (aHas && bHas) {
        return Date.parse(b.scheduledTime!) - Date.parse(a.scheduledTime!);
      }
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    }
    // newest (default)
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });

  return sorted;
}

/** Returns true when an invitation message is long enough to merit an inline expand toggle. */
export function needsMessageTruncation(text: string | null | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length > 85) return true;
  const lines = trimmed.split(/\r?\n/);
  return lines.length > 3;
}
