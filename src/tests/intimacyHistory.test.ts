import { describe, it, expect } from 'vitest';
import type { IntimacyRequest } from '../services/api';
import {
  computeDashboardMetrics,
  computeRelationshipWarmth,
  filterAndSortRequests,
  needsMessageTruncation,
} from '../utils/intimacyHistory';

function makeRequest(overrides: Partial<IntimacyRequest> = {}): IntimacyRequest {
  return {
    id: 'req-1',
    senderId: 'user-a',
    receiverId: 'user-b',
    senderNickname: '小安',
    receiverNickname: '阿哲',
    messageContent: '今晚想不想一起看電影？',
    requestType: 'intimate',
    status: 'accepted',
    createdAt: '2026-12-19T10:00:00Z',
    expiresAt: '2026-12-26T10:00:00Z',
    direction: 'received',
    ...overrides,
  };
}

describe('computeDashboardMetrics', () => {
  it('computes 30-day totals and acceptance rate as accepted / replied', () => {
    const m = computeDashboardMetrics({
      week: { accepted: 0, rejected: 0, unanswered: 0 },
      month: { accepted: 3, rejected: 1, unanswered: 2 },
    });
    expect(m).toEqual({
      accepted: 3,
      pending: 2,
      declined: 1,
      total: 6,
      replied: 4,
      acceptanceRate: 75,
    });
  });

  it('returns null acceptance rate when no invitations have been replied to yet', () => {
    const m = computeDashboardMetrics({
      week: { accepted: 0, rejected: 0, unanswered: 1 },
      month: { accepted: 0, rejected: 0, unanswered: 2 },
    });
    expect(m.total).toBe(2);
    expect(m.replied).toBe(0);
    expect(m.acceptanceRate).toBeNull();
  });

  it('handles 1 accepted invitation cleanly', () => {
    const m = computeDashboardMetrics({
      week: { accepted: 0, rejected: 0, unanswered: 0 },
      month: { accepted: 1, rejected: 0, unanswered: 0 },
    });
    expect(m.total).toBe(1);
    expect(m.acceptanceRate).toBe(100);
  });
});

describe('computeRelationshipWarmth', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const tz = 'Asia/Taipei';

  it('counts completed date invitations and date records without double-counting, and tracks upcoming dates', () => {
    const records = [
      { date: '2026-12-20', time: '22:00', activityType: 'date', description: '大稻埕河堤散步' },
      { date: '2026-12-21', time: '22:00', activityType: 'intimate', description: '睡前抱抱聊天' },
      { date: '2026-11-10', time: '21:30', activityType: 'intimate', roleplayScript: '隔壁被選走的小香' },
    ];
    const items: IntimacyRequest[] = [
      // Same day as date record 2026-12-20 → should NOT double-count
      makeRequest({
        id: 'r1',
        direction: 'received',
        requestType: 'date',
        dateTheme: '散步兜風',
        dateLocation: '大稻埕碼頭',
        status: 'accepted',
        scheduledTime: '2026-12-20T13:00:00Z', // 2026-12-20 21:00 Taipei
        createdAt: '2026-12-19T10:00:00Z',
      }),
      // Accepted date invite on a distinct day in Dec (past) → counts as 2nd completed date this month
      makeRequest({
        id: 'r2',
        direction: 'sent',
        requestType: 'date',
        dateTheme: '吃頓好料',
        dateLocation: '信義區餐酒館',
        status: 'accepted',
        scheduledTime: '2026-12-24T13:00:00Z', // 2026-12-24 21:00 Taipei
        createdAt: '2026-12-22T10:00:00Z',
      }),
      // Future scheduled accepted date invite in Dec → upcoming, not completed yet
      makeRequest({
        id: 'r3',
        direction: 'received',
        requestType: 'date',
        dateTheme: '電影時光',
        dateLocation: '威秀影城',
        status: 'accepted',
        scheduledTime: '2026-12-30T13:00:00Z',
        createdAt: '2026-12-25T10:00:00Z',
        messageContent: '跨年前夕一起看電影',
      }),
      // Non-date accepted invite → counts in yearly memories, NOT in datesThisMonth
      makeRequest({
        id: 'r4',
        direction: 'sent',
        requestType: 'intimate',
        status: 'accepted',
        scheduledTime: '2026-12-23T13:00:00Z',
        createdAt: '2026-12-23T10:00:00Z',
      }),
    ];

    const warmth = computeRelationshipWarmth({
      items,
      records,
      meId: 'user-b',
      meNickname: '阿哲',
      tz,
      now,
    });

    expect(warmth.datesThisMonth).toBe(2); // 12-20 (date record) + 12-24 (completed date invite)
    expect(warmth.upcomingDatesThisMonth).toBe(1); // 12-30 upcoming accepted date invite
    expect(warmth.memoriesThisYear).toBe(5); // 11-10, 12-20, 12-21 records + 12-23, 12-24 invites
    expect(warmth.latestExperience?.title).toBe('🍷 吃頓好料・信義區餐酒館');
    expect(warmth.latestExperience?.dateYmd).toBe('2026-12-24');
    expect(warmth.recentInitiative).toEqual({
      tone: 'mutual',
      meInitiated: true,
      partnerInitiated: true,
    });
  });

  it('detects quiet, me_only, and partner_only initiation rhythms', () => {
    const quiet = computeRelationshipWarmth({
      items: [makeRequest({ createdAt: '2026-09-01T10:00:00Z' })],
      records: [],
      meId: 'u1',
      meNickname: 'A',
      tz,
      now,
    });
    expect(quiet.recentInitiative.tone).toBe('quiet');

    const meOnly = computeRelationshipWarmth({
      items: [makeRequest({ direction: 'sent', createdAt: '2026-12-20T10:00:00Z' })],
      records: [],
      meId: 'u1',
      meNickname: 'A',
      tz,
      now,
    });
    expect(meOnly.recentInitiative.tone).toBe('me_only');

    const partnerOnly = computeRelationshipWarmth({
      items: [makeRequest({ direction: 'received', createdAt: '2026-12-20T10:00:00Z' })],
      records: [],
      meId: 'u1',
      meNickname: 'A',
      tz,
      now,
    });
    expect(partnerOnly.recentInitiative.tone).toBe('partner_only');
  });
});

describe('filterAndSortRequests & needsMessageTruncation', () => {
  const items: IntimacyRequest[] = [
    makeRequest({
      id: 'a',
      status: 'pending',
      requestType: 'date',
      dateTheme: '咖啡甜點',
      dateLocation: '民生社區咖啡廳',
      messageContent: '這週五下午想跟你單獨約會',
      createdAt: '2026-12-10T10:00:00Z',
      scheduledTime: '2026-12-28T12:00:00Z',
    }),
    makeRequest({
      id: 'b',
      status: 'accepted',
      messageContent: '林總監，今天想不想特別放鬆一下？',
      scriptTitle: '隔壁被選走的小香',
      createdAt: '2026-12-19T10:00:00Z',
      scheduledTime: '2026-12-27T06:24:00Z',
    }),
    makeRequest({
      id: 'c',
      status: 'rejected',
      messageContent: '今晚有點累，下次再約',
      createdAt: '2026-12-15T10:00:00Z',
    }),
  ];

  it('filters by status and searches message, script, and date location/theme', () => {
    expect(
      filterAndSortRequests(items, { query: '', statusFilter: 'pending', sortBy: 'newest' }).map((x) => x.id),
    ).toEqual(['a']);
    expect(
      filterAndSortRequests(items, { query: '小香', statusFilter: 'all', sortBy: 'newest' }).map((x) => x.id),
    ).toEqual(['b']);
    expect(
      filterAndSortRequests(items, { query: '民生社區', statusFilter: 'all', sortBy: 'newest' }).map((x) => x.id),
    ).toEqual(['a']);
    expect(
      filterAndSortRequests(items, { query: '', statusFilter: 'declined', sortBy: 'newest' }).map((x) => x.id),
    ).toEqual(['c']);
  });

  it('sorts by newest, oldest, and scheduled time', () => {
    expect(
      filterAndSortRequests(items, { query: '', statusFilter: 'all', sortBy: 'newest' }).map((x) => x.id),
    ).toEqual(['b', 'c', 'a']);
    expect(
      filterAndSortRequests(items, { query: '', statusFilter: 'all', sortBy: 'oldest' }).map((x) => x.id),
    ).toEqual(['a', 'c', 'b']);
    expect(
      filterAndSortRequests(items, { query: '', statusFilter: 'all', sortBy: 'scheduled' }).map((x) => x.id),
    ).toEqual(['a', 'b', 'c']);
  });

  it('detects long messages needing truncation', () => {
    expect(needsMessageTruncation('短訊息')).toBe(false);
    expect(needsMessageTruncation('第一行\n第二行\n第三行\n第四行')).toBe(true);
    expect(needsMessageTruncation('這是一段很長的親密邀請文字，'.repeat(8))).toBe(true);
  });
});
