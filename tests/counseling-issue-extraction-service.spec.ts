import { test, expect } from '@playwright/test';

/* eslint-disable @typescript-eslint/no-require-imports */
const mockProvider = require('../services/llm/mockProvider');
const counselingIssuesService = require('../services/counselingIssuesService');

// Unit & contract tests for Level 1 Automatic Issue Extraction and Level 2
// Incremental Cross-Conversation Recurring Needs Analysis (no live DB or paid
// LLM required — exercises the real mockProvider and service helpers).

test.describe('Automatic Issue Extraction & Incremental Recurring Needs (Logic)', () => {
  test('extracts multiple distinct unresolved issues from a completed parenting disagreement', async () => {
    const out = await mockProvider.extractConversationIssues({
      event: {
        id: 'evt-1',
        title: '在公園帶孩子回家的爭執',
        summary: '雙方對於什麼時候該帶孩子離開公園以及由誰決定產生分歧，最後沒有共識。',
        tags: ['育兒', '溝通'],
        emotions: ['委屈', '焦慮'],
      },
      messages: [
        { senderId: 'u1', senderName: '小美', content: '你都沒有先跟我討論，就直接決定要帶孩子離開公園，我覺得沒有被尊重。', isAi: false },
        { senderId: 'u2', senderName: '小明', content: '當時孩子已經很累了，我覺得應該早點回家，我們對孩子的界線本來就不同。', isAi: false },
      ],
      closure: { status: 'finalized', shared_decision_status: 'none' },
      existingIssues: [],
      oneSided: false,
    });

    expect(out.suggested_issues.length).toBeGreaterThanOrEqual(2);
    for (const issue of out.suggested_issues) {
      expect(issue.title.length).toBeGreaterThan(0);
      expect(issue.description.length).toBeGreaterThan(0);
      expect(issue.context.length).toBeGreaterThan(0);
      expect(Array.isArray(issue.underlying_needs)).toBe(true);
      expect(issue.underlying_needs.length).toBeGreaterThan(0);
      // Needs must be phrased as hypotheses, never absolute diagnoses.
      expect(issue.underlying_needs.some((n: string) => /可能|或許|值得/.test(n))).toBe(true);
    }
  });

  test('Edge Case 5: short conversation with insufficient context returns empty array', async () => {
    const out = await mockProvider.extractConversationIssues({
      event: { id: 'evt-short', title: '小事', summary: '晚點聊', tags: [], emotions: [] },
      messages: [{ senderId: 'u1', senderName: 'A', content: '好喔', isAi: false }],
      closure: { status: 'finalized' },
      existingIssues: [],
      oneSided: true,
    });

    expect(out.suggested_issues).toEqual([]);
  });

  test('Edge Case 2: clearly resolved conversation returns empty array', async () => {
    const out = await mockProvider.extractConversationIssues({
      event: {
        id: 'evt-resolved',
        title: '晚餐吃什麼',
        summary: '兩個人剛開始意見不同，但已經完全說開也達成共識。',
        tags: ['行程'],
        emotions: [],
      },
      messages: [
        { senderId: 'u1', senderName: 'A', content: '我想吃拉麵，但你說想吃清淡一點。', isAi: false },
        { senderId: 'u2', senderName: 'B', content: '沒事了謝謝你願意配合，我們都解決了也完全達成共識。', isAi: false },
      ],
      closure: { status: 'finalized', shared_decision_status: 'agreed' },
      existingIssues: [],
      oneSided: false,
    });

    expect(out.suggested_issues).toEqual([]);
  });

  test('Edge Case 6: one-sided conversation distinguishes observed statements from unexpressed partner view', async () => {
    const out = await mockProvider.extractConversationIssues({
      event: {
        id: 'evt-onesided',
        title: '週末安排沒被詢問',
        summary: '一方覺得週末行程已經被直接決定，沒有事先討論，希望被聽見。',
        tags: ['溝通'],
        emotions: ['失落'],
      },
      messages: [
        { senderId: 'u1', senderName: '小美', content: '你已經答應週末出遊卻沒有先問我，我覺得自己的想法沒有被考慮到。', isAi: false },
        { senderId: 'u1', senderName: '小美', content: '我希望能一起討論再決定。', isAi: false },
      ],
      closure: { status: 'finalized' },
      existingIssues: [],
      oneSided: true,
    });

    expect(out.suggested_issues.length).toBeGreaterThanOrEqual(1);
    expect(out.suggested_issues[0].context).toContain('僅有小美表達觀點');
    expect(out.suggested_issues[0].context).toContain('另一方的想法尚未充分呈現');
  });

  test('Edge Case 4: flags potential duplicate against existing confirmed Counseling Summary issue', async () => {
    const existingId = '11111111-1111-1111-1111-111111111111';
    const out = await mockProvider.extractConversationIssues({
      event: {
        id: 'evt-dup',
        title: '週末家族聚餐沒先商量',
        summary: '又一次沒有先討論就直接做決定，讓一方覺得沒有被尊重。',
        tags: ['溝通'],
        emotions: ['委屈'],
      },
      messages: [
        { senderId: 'u1', senderName: '小美', content: '你又沒先跟我討論就直接答應聚餐，我需要被尊重。', isAi: false },
        { senderId: 'u2', senderName: '小明', content: '我以為你不會介意，忘記先商量了。', isAi: false },
      ],
      closure: { status: 'finalized' },
      existingIssues: [
        {
          id: existingId,
          title: '溝通與共同決策時的期待落差',
          description: '雙方對於在關鍵情境中如何先溝通再做決定，可能存在不同期待。',
        },
      ],
      oneSided: false,
    });

    const decisionIssue = out.suggested_issues.find((i: { possible_duplicate_of_id: string | null }) => i.possible_duplicate_of_id === existingId);
    expect(decisionIssue).toBeTruthy();
  });

  test('Level 2 incremental analysis: single incident creates no pattern; 2nd creates emerging; 3rd updates existing pattern', async () => {
    const issue1 = {
      id: 'iss-1',
      sourceEventId: 'evt-a',
      sourceEventTitle: '公園教養分歧',
      title: '育兒決策未先溝通',
      description: '在公園事件中，一方覺得另一方未先討論就做決定。',
      context: '公園事件',
      underlyingNeeds: ['希望在決定前被聽見'],
      participantAttributions: [{ who: '小美', note: '希望先商量' }],
    };

    // 1st conversation alone → 0 patterns (AC 10.8: single incidents are NOT recurring patterns)
    const step1 = await mockProvider.analyzeRecurringPatternsIncremental({
      newIssue: issue1,
      confirmedIssues: [issue1],
      existingPatterns: [],
      dismissedPatternTitles: [],
    });
    expect(step1.updates).toEqual([]);
    expect(step1.new_patterns).toEqual([]);

    // 2nd distinct conversation sharing the underlying need → proposes new pattern (emerging)
    const issue2 = {
      id: 'iss-2',
      sourceEventId: 'evt-b',
      sourceEventTitle: '週末家庭行程安排',
      title: '週末安排未先商量',
      description: '安排週末行程時，一方感覺自己的偏好被忽略。',
      context: '週末安排',
      underlyingNeeds: ['期待想法被納入討論'],
      participantAttributions: [{ who: '小美', note: '感覺偏好被忽略' }],
    };

    const step2 = await mockProvider.analyzeRecurringPatternsIncremental({
      newIssue: issue2,
      confirmedIssues: [issue1, issue2],
      existingPatterns: [],
      dismissedPatternTitles: [],
    });
    expect(step2.new_patterns.length).toBeGreaterThanOrEqual(1);
    const created = step2.new_patterns[0];
    expect(created.matched_issue_ids).toContain('iss-1');
    expect(created.matched_issue_ids).toContain('iss-2');
    expect(counselingIssuesService.computeConfidence(2, 'suggested')).toBe('emerging');

    // 3rd distinct conversation → incrementally updates the existing pattern (no duplicate pattern!)
    const issue3 = {
      id: 'iss-3',
      sourceEventId: 'evt-c',
      sourceEventTitle: '家務分工溝通',
      title: '家務責任分配未共同討論',
      description: '一方覺得家務分工未經雙方同意就直接決定。',
      context: '家務分工',
      underlyingNeeds: ['期待共同參與決定與互相尊重'],
      participantAttributions: [{ who: '小美', note: '期待共同決定' }],
    };

    const step3 = await mockProvider.analyzeRecurringPatternsIncremental({
      newIssue: issue3,
      confirmedIssues: [issue1, issue2, issue3],
      existingPatterns: [
        {
          id: 'pat-1',
          title: created.title,
          description: created.description,
          patternType: created.pattern_type,
          category: created.category,
          frequency: 2,
          status: 'suggested',
        },
      ],
      dismissedPatternTitles: [],
    });
    expect(step3.updates.some((u: { pattern_id: string }) => u.pattern_id === 'pat-1')).toBe(true);
    expect(counselingIssuesService.computeConfidence(3, 'suggested')).toBe('recurring');
    expect(counselingIssuesService.computeConfidence(3, 'confirmed')).toBe('strong');
  });

  test('Level 2 respects dismissed pattern titles and does not recreate them', async () => {
    const issue1 = {
      id: 'iss-1',
      sourceEventId: 'evt-a',
      title: '溝通與決策期待落差',
      description: '沒先討論就決定',
      context: '',
      underlyingNeeds: ['被聽見'],
    };
    const issue2 = {
      id: 'iss-2',
      sourceEventId: 'evt-b',
      title: '週末安排未先商量',
      description: '沒先討論就決定週末計畫',
      context: '',
      underlyingNeeds: ['被聽見'],
    };

    const out = await mockProvider.analyzeRecurringPatternsIncremental({
      newIssue: issue2,
      confirmedIssues: [issue1, issue2],
      existingPatterns: [],
      dismissedPatternTitles: ['在共同決定中感到被聽見與被納入討論'],
    });

    expect(out.new_patterns.some((p: { title: string }) => p.title === '在共同決定中感到被聽見與被納入討論')).toBe(false);
  });
});
