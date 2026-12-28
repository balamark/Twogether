import React, { useState } from 'react';
import {
  ArrowUpRight,
  BookmarkCheck,
  Check,
  ChevronDown,
  Edit3,
  Layers,
  Loader2,
  MessageSquare,
  Repeat,
  Trash2,
  X,
} from 'lucide-react';
import {
  apiService,
  type CounselingIssue,
  type RecurringPattern,
  type RecurringPatternConfidence,
} from '../services/api';
import type { Notification } from './ErrorNotification';
import { tr } from '../i18n/tr';

interface Props {
  confirmedIssues: CounselingIssue[];
  pendingSuggestions: CounselingIssue[];
  patterns: RecurringPattern[];
  onRefresh: () => Promise<void>;
  onOpenEvent?: (eventId: string) => void;
  showNotification: (n: Omit<Notification, 'id'>) => void;
}

function formatDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function confidenceBadge(confidence: RecurringPatternConfidence): { label: string; className: string } {
  switch (confidence) {
    case 'strong':
      return {
        label: tr('已確認的反覆模式', 'Strong recurring pattern'),
        className: 'bg-petal-rose-deep text-white',
      };
    case 'recurring':
      return {
        label: tr('反覆出現的主題', 'Recurring theme'),
        className: 'bg-petal-rose-deep/15 text-petal-rose-deep',
      };
    default:
      return {
        label: tr('浮現中的模式', 'Emerging pattern'),
        className: 'bg-petal-sage/15 text-petal-sage-deep',
      };
  }
}

function categoryLabel(category: string): string {
  const map: Record<string, [string, string]> = {
    communication: ['溝通與決策', 'Communication'],
    parenting: ['育兒教養', 'Parenting'],
    emotional_connection: ['情緒連結', 'Emotional connection'],
    household: ['家務分工', 'Household'],
    trust: ['信任與安全感', 'Trust'],
    autonomy: ['自主與界線', 'Autonomy'],
    fairness: ['公平感', 'Fairness'],
    intimacy: ['親密關係', 'Intimacy'],
    other: ['其他主題', 'Other'],
  };
  const pair = map[category] || map.other;
  return tr(pair[0], pair[1]);
}

const CounselingIssuesSection: React.FC<Props> = ({
  confirmedIssues,
  pendingSuggestions,
  patterns,
  onRefresh,
  onOpenEvent,
  showNotification,
}) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingOpen, setPendingOpen] = useState(false);

  // Edit state for Level 1 issues
  const [editingIssueId, setEditingIssueId] = useState<string | null>(null);
  const [issueTitle, setIssueTitle] = useState('');
  const [issueDesc, setIssueDesc] = useState('');
  const [issueCtx, setIssueCtx] = useState('');

  // Edit state & expanded conversations state for Level 2 patterns
  const [editingPatternId, setEditingPatternId] = useState<string | null>(null);
  const [patternTitle, setPatternTitle] = useState('');
  const [patternDesc, setPatternDesc] = useState('');
  const [expandedPatternIds, setExpandedPatternIds] = useState<Record<string, boolean>>({});

  const suggestedPatterns = patterns.filter((p) => p.status === 'suggested');
  const confirmedPatterns = patterns.filter((p) => p.status === 'confirmed');

  if (
    confirmedIssues.length === 0 &&
    pendingSuggestions.length === 0 &&
    patterns.length === 0
  ) {
    return null;
  }

  const togglePatternConversations = (id: string) => {
    setExpandedPatternIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // --- Level 1 handlers ---------------------------------------------------
  const startIssueEdit = (iss: CounselingIssue) => {
    setEditingIssueId(iss.id);
    setIssueTitle(iss.title);
    setIssueDesc(iss.description);
    setIssueCtx(iss.context);
  };

  const saveIssueEdit = async (issueId: string) => {
    const title = issueTitle.trim();
    if (!title) return;
    setBusyId(issueId);
    try {
      await apiService.editCounselingIssue(issueId, {
        title,
        description: issueDesc.trim(),
        context: issueCtx.trim(),
      });
      setEditingIssueId(null);
      await onRefresh();
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法更新議題', 'Couldn\'t update topic'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const confirmPendingIssue = async (iss: CounselingIssue, mergeIntoIssueId?: string | null) => {
    setBusyId(iss.id);
    try {
      const res = await apiService.confirmCounselingIssue(iss.id, mergeIntoIssueId ? { mergeIntoIssueId } : {});
      await onRefresh();
      if (res.alreadyConfirmed) {
        showNotification({
          type: 'info',
          title: tr('議題已在諮商摘要中', 'Already in Counseling Summary'),
          message: tr('這個議題已經加入諮商摘要了，不會重複建立。', 'This topic is already in your Counseling Summary — no duplicate created.'),
          duration: 3000,
        });
      } else if (res.merged) {
        showNotification({
          type: 'success',
          title: tr('已併入既有議題', 'Added as supporting context'),
          message: tr('諮商摘要裡已有相同／相似議題，已將這次對話脈絡併入，不重複建立項目。', 'Attached this conversation as supporting context without creating a duplicate.'),
          duration: 3500,
        });
      } else {
        showNotification({
          type: 'success',
          title: tr('已加入諮商摘要', 'Added to Counseling Summary'),
          message: tr('這個議題已整理進你們的諮商準備清單', 'Updated your counseling preparation summary'),
          duration: 3000,
        });
      }
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法加入', 'Couldn\'t add topic'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const dismissIssue = async (issueId: string) => {
    setBusyId(issueId);
    try {
      await apiService.dismissCounselingIssue(issueId);
      await onRefresh();
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法移除', 'Couldn\'t remove topic'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  // --- Level 2 handlers ---------------------------------------------------
  const startPatternEdit = (p: RecurringPattern) => {
    setEditingPatternId(p.id);
    setPatternTitle(p.title);
    setPatternDesc(p.description);
  };

  const savePatternEdit = async (patternId: string) => {
    const title = patternTitle.trim();
    if (!title) return;
    setBusyId(patternId);
    try {
      await apiService.editRecurringPattern(patternId, {
        title,
        description: patternDesc.trim(),
      });
      setEditingPatternId(null);
      await onRefresh();
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法更新主題', 'Couldn\'t update theme'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const confirmPattern = async (p: RecurringPattern) => {
    setBusyId(p.id);
    try {
      const isEditingThis = editingPatternId === p.id;
      await apiService.confirmRecurringPattern(
        p.id,
        isEditingThis ? { title: patternTitle.trim() || p.title, description: patternDesc.trim() } : {}
      );
      if (isEditingThis) setEditingPatternId(null);
      await onRefresh();
      showNotification({
        type: 'success',
        title: tr('已加入反覆主題', 'Added recurring theme'),
        message: tr('這個跨對話主題已納入諮商摘要，方便與心理師深入討論。', 'Added to Counseling Summary with links to all supporting conversations.'),
        duration: 3500,
      });
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('加入失敗', 'Couldn\'t confirm theme'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const dismissPattern = async (patternId: string) => {
    setBusyId(patternId);
    try {
      await apiService.dismissRecurringPattern(patternId);
      if (editingPatternId === patternId) setEditingPatternId(null);
      await onRefresh();
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法略過', 'Couldn\'t dismiss theme'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const renderEventLink = (eventId: string | null, title: string, keyPrefix: string) => {
    if (!eventId) {
      return (
        <span key={keyPrefix} className="inline-flex items-center gap-1 font-body text-xs text-petal-muted">
          <MessageSquare className="w-3 h-3" />
          {title || tr('原始對話', 'Original conversation')}
        </span>
      );
    }
    if (!onOpenEvent) {
      return (
        <span
          key={keyPrefix}
          className="inline-flex items-center gap-1 rounded-full bg-petal-cream-2 px-2.5 py-0.5 font-body text-xs text-petal-ink-soft"
        >
          <MessageSquare className="w-3 h-3" />
          {title || tr('查看原對話', 'Source conversation')}
        </span>
      );
    }
    return (
      <button
        key={keyPrefix}
        type="button"
        onClick={() => onOpenEvent(eventId)}
        data-testid={`open-source-event-${eventId}`}
        className="inline-flex items-center gap-1 rounded-full border border-petal-rule bg-petal-cream-2/70 hover:border-petal-rose-deep hover:text-petal-rose-deep px-2.5 py-0.5 font-body text-xs text-petal-ink transition-colors"
      >
        <MessageSquare className="w-3 h-3 shrink-0" />
        <span className="truncate max-w-[200px]">{title || tr('回到原始對話', 'Open conversation')}</span>
        <ArrowUpRight className="w-3 h-3 shrink-0" />
      </button>
    );
  };

  const renderPatternCard = (p: RecurringPattern) => {
    const isEditing = editingPatternId === p.id;
    const isBusy = busyId === p.id;
    const badge = confidenceBadge(p.confidence);
    const convsOpen = expandedPatternIds[p.id] ?? true;

    return (
      <div
        key={p.id}
        data-testid={p.status === 'confirmed' ? 'recurring-pattern-confirmed-card' : 'recurring-pattern-suggested-card'}
        className={`rounded-xl border p-4 space-y-2.5 ${
          p.status === 'confirmed'
            ? 'border-petal-sage/50 bg-white'
            : 'border-petal-rose-soft bg-petal-rose-soft/10'
        }`}
      >
        {isEditing ? (
          <div className="space-y-2" data-testid="recurring-pattern-editor">
            <input
              type="text"
              value={patternTitle}
              onChange={(e) => setPatternTitle(e.target.value)}
              maxLength={160}
              data-testid="recurring-pattern-edit-title"
              className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-white focus:border-petal-ink focus:outline-none font-body text-sm text-petal-ink"
            />
            <textarea
              value={patternDesc}
              onChange={(e) => setPatternDesc(e.target.value)}
              maxLength={1000}
              rows={2}
              data-testid="recurring-pattern-edit-description"
              className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-white focus:border-petal-ink focus:outline-none font-body text-xs text-petal-ink resize-none"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => savePatternEdit(p.id)}
                data-testid="recurring-pattern-save-edit"
                className="inline-flex items-center gap-1 rounded-full bg-petal-ink text-white font-body text-xs px-3 py-1.5"
              >
                <Check className="w-3.5 h-3.5" />
                {tr('儲存', 'Save')}
              </button>
              <button
                type="button"
                onClick={() => setEditingPatternId(null)}
                className="rounded-full border border-petal-rule px-3 py-1.5 font-body text-xs text-petal-ink-soft"
              >
                {tr('取消', 'Cancel')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 font-body text-[11px] font-medium ${badge.className}`}>
                    {badge.label}
                  </span>
                  <span className="inline-flex items-center rounded-full bg-petal-cream-2 px-2 py-0.5 font-body text-[11px] text-petal-ink-soft">
                    {categoryLabel(p.category)}
                  </span>
                  <span className="font-body text-[11px] text-petal-muted">
                    {tr(`跨 ${p.frequency} 段對話`, `Identified across ${p.frequency} conversations`)}
                  </span>
                </div>
                <div className="font-display text-base text-petal-ink leading-snug">
                  {p.title}
                </div>
              </div>
            </div>

            {p.description && (
              <p className="font-body text-sm text-petal-ink-soft leading-relaxed">
                {p.description}
              </p>
            )}

            {p.expressedBy.length > 0 && (
              <div className="font-body text-[11px] text-petal-muted">
                {tr('關切視角：', 'Noted by: ')}
                {p.expressedBy.map((e) => e.who).join(tr('、', ', '))}
              </div>
            )}

            {/* Supporting conversations & linked Level 1 issues */}
            {p.linkedConversations.length > 0 && (
              <div className="pt-0.5">
                <button
                  type="button"
                  onClick={() => togglePatternConversations(p.id)}
                  data-testid="pattern-conversations-toggle"
                  className="inline-flex items-center gap-1 font-body text-[11px] font-medium text-petal-sage-deep hover:underline"
                >
                  {tr(`相關對話（${p.linkedConversations.length}）`, `Related conversations (${p.linkedConversations.length})`)}
                  <ChevronDown className={`w-3 h-3 transition-transform ${convsOpen ? 'rotate-180' : ''}`} />
                </button>
                {convsOpen && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5" data-testid="pattern-related-conversations">
                    {p.linkedConversations.map((c) => renderEventLink(c.eventId, c.title, `${p.id}-${c.eventId}`))}
                  </div>
                )}
              </div>
            )}

            {/* Actions */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {p.status === 'suggested' && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => confirmPattern(p)}
                  data-testid="pattern-confirm"
                  className="inline-flex items-center gap-1.5 rounded-full bg-petal-rose-deep text-white font-body text-xs font-medium px-3.5 py-1.5 shadow-sm hover:opacity-90 disabled:opacity-50"
                >
                  {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  {tr('加入諮商摘要', 'Add to Counseling Summary')}
                </button>
              )}
              <button
                type="button"
                disabled={isBusy}
                onClick={() => startPatternEdit(p)}
                data-testid="pattern-edit"
                className="inline-flex items-center gap-1 rounded-full border border-petal-rule bg-white px-3 py-1.5 font-body text-xs text-petal-ink-soft hover:text-petal-ink disabled:opacity-50"
              >
                <Edit3 className="w-3.5 h-3.5" />
                {tr('編輯', 'Edit')}
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => dismissPattern(p.id)}
                data-testid="pattern-dismiss"
                className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 font-body text-xs text-petal-muted hover:text-petal-ink disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5" />
                {p.status === 'confirmed' ? tr('移出摘要', 'Remove') : tr('略過', 'Dismiss')}
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="mt-5 pt-5 border-t border-petal-rule space-y-5" data-testid="counseling-issues-section">
      {/* Pending unreviewed suggestions shortcut */}
      {pendingSuggestions.length > 0 && (
        <div
          data-testid="counseling-pending-suggestions"
          className="rounded-xl border border-petal-rose-soft bg-petal-rose-soft/15 px-3.5 py-2.5 space-y-2.5"
        >
          <button
            type="button"
            onClick={() => setPendingOpen((v) => !v)}
            className="w-full flex items-center justify-between gap-2 text-left"
          >
            <span className="font-body text-xs font-medium text-petal-rose-deep">
              {tr(
                `有 ${pendingSuggestions.length} 個來自已完成對話的建議議題尚未檢視`,
                `${pendingSuggestions.length} suggested topic${pendingSuggestions.length === 1 ? '' : 's'} from completed conversations awaiting review`
              )}
            </span>
            <ChevronDown className={`w-4 h-4 text-petal-rose-deep transition-transform ${pendingOpen ? 'rotate-180' : ''}`} />
          </button>
          {pendingOpen && (
            <div className="space-y-2">
              {pendingSuggestions.map((iss) => (
                <div key={iss.id} className="rounded-lg border border-petal-rule bg-white p-3 space-y-2" data-testid="counseling-pending-suggestion-card">
                  <div className="font-body text-sm font-medium text-petal-ink">{iss.title}</div>
                  {iss.description && <p className="font-body text-xs text-petal-ink-soft">{iss.description}</p>}
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {renderEventLink(iss.sourceEventId, iss.sourceEventTitle, `pend-${iss.id}`)}
                  </div>
                  {iss.duplicateOf && (
                    <div
                      data-testid="pending-suggestion-duplicate-notice"
                      className="rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 font-body text-xs text-amber-900 leading-relaxed"
                    >
                      <span className="font-medium">
                        {iss.duplicateOf.isExactDuplicate
                          ? tr('諮商摘要裡已有相同議題：', 'Already in Counseling Summary: ')
                          : tr('諮商摘要裡已有相似議題：', 'Similar topic already in Counseling Summary: ')}
                      </span>
                      「{iss.duplicateOf.title}」
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {iss.duplicateOf && (
                      <button
                        type="button"
                        disabled={busyId === iss.id}
                        onClick={() => confirmPendingIssue(iss, iss.duplicateOf!.id)}
                        data-testid="pending-suggestion-merge"
                        className="rounded-full bg-amber-700 text-white font-body text-xs font-medium px-3 py-1 hover:opacity-90 disabled:opacity-50"
                      >
                        {tr('併入既有議題作為補充脈絡', 'Merge into existing')}
                      </button>
                    )}
                    {!iss.duplicateOf?.isExactDuplicate && (
                      <button
                        type="button"
                        disabled={busyId === iss.id}
                        onClick={() => confirmPendingIssue(iss)}
                        data-testid="pending-suggestion-confirm"
                        className="rounded-full bg-petal-rose-deep text-white font-body text-xs px-3 py-1 hover:opacity-90 disabled:opacity-50"
                      >
                        {iss.duplicateOf
                          ? tr('仍另建獨立議題', 'Add as separate topic')
                          : tr('加入諮商摘要', 'Add to summary')}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyId === iss.id}
                      onClick={() => dismissIssue(iss.id)}
                      data-testid="pending-suggestion-dismiss"
                      className="font-body text-xs text-petal-muted hover:text-petal-ink px-2 py-1"
                    >
                      {tr('略過', 'Dismiss')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Level 2: Recurring Themes & Needs (Cross-Conversation Intelligence) */}
      {(suggestedPatterns.length > 0 || confirmedPatterns.length > 0) && (
        <div className="space-y-3" data-testid="counseling-level2-patterns">
          <div className="flex items-center gap-1.5 text-petal-sage-deep">
            <Repeat className="w-4 h-4" strokeWidth={1.5} />
            <h4 className="font-display italic text-base text-petal-ink">
              {tr('反覆出現的主題與需求', 'Recurring themes & needs')}
            </h4>
          </div>
          <p className="font-body text-xs text-petal-muted leading-relaxed">
            {tr(
              '從多段不同對話的已確認議題中，整理出可能反覆出現的底層需求或互動模式（僅供與心理師一起探索，非心理診斷）。',
              'Patterns and possible underlying needs observed across multiple conversations — meant for exploration with your counselor, not as a diagnosis.'
            )}
          </p>

          {suggestedPatterns.length > 0 && (
            <div className="space-y-2.5">
              <div className="font-body text-[11px] font-medium uppercase tracking-[0.12em] text-petal-rose-deep">
                {tr('建議檢視的反覆主題', 'Suggested recurring themes')}
              </div>
              {suggestedPatterns.map(renderPatternCard)}
            </div>
          )}

          {confirmedPatterns.length > 0 && (
            <div className="space-y-2.5">
              <div className="font-body text-[11px] font-medium uppercase tracking-[0.12em] text-petal-sage-deep">
                {tr('已納入諮商摘要的反覆主題', 'Confirmed recurring themes')}
              </div>
              {confirmedPatterns.map(renderPatternCard)}
            </div>
          )}
        </div>
      )}

      {/* Level 1: Confirmed Unresolved Issues (Single Conversations) */}
      {confirmedIssues.length > 0 && (
        <div className="space-y-3" data-testid="counseling-level1-issues">
          <div className="flex items-center gap-1.5 text-petal-sage-deep">
            <Layers className="w-4 h-4" strokeWidth={1.5} />
            <h4 className="font-display italic text-base text-petal-ink">
              {tr('待帶去諮商的未解議題', 'Unresolved issues for counseling')}
            </h4>
            <span className="font-body text-xs text-petal-muted">({confirmedIssues.length})</span>
          </div>

          <div className="space-y-2.5">
            {confirmedIssues.map((iss) => {
              const isEditing = editingIssueId === iss.id;
              const isBusy = busyId === iss.id;

              return (
                <div
                  key={iss.id}
                  data-testid="counseling-confirmed-issue-card"
                  className="rounded-xl border border-petal-rule bg-white p-4 space-y-2"
                >
                  {isEditing ? (
                    <div className="space-y-2" data-testid="counseling-issue-editor">
                      <input
                        type="text"
                        value={issueTitle}
                        onChange={(e) => setIssueTitle(e.target.value)}
                        maxLength={160}
                        className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-petal-cream-2/50 font-body text-sm text-petal-ink"
                      />
                      <textarea
                        value={issueDesc}
                        onChange={(e) => setIssueDesc(e.target.value)}
                        maxLength={1000}
                        rows={2}
                        className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-petal-cream-2/50 font-body text-xs text-petal-ink resize-none"
                      />
                      <textarea
                        value={issueCtx}
                        onChange={(e) => setIssueCtx(e.target.value)}
                        maxLength={1000}
                        rows={2}
                        className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-petal-cream-2/50 font-body text-xs text-petal-ink resize-none"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => saveIssueEdit(iss.id)}
                          className="inline-flex items-center gap-1 rounded-full bg-petal-ink text-white font-body text-xs px-3 py-1.5"
                        >
                          <Check className="w-3.5 h-3.5" />
                          {tr('儲存', 'Save')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingIssueId(null)}
                          className="rounded-full border border-petal-rule px-3 py-1.5 font-body text-xs text-petal-ink-soft"
                        >
                          {tr('取消', 'Cancel')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-display text-base text-petal-ink leading-snug">
                          {iss.title}
                        </div>
                        <span className="shrink-0 font-body text-[11px] text-petal-muted">
                          {formatDate(iss.addedToSummaryAt || iss.createdAt)}
                        </span>
                      </div>

                      {iss.description && (
                        <p className="font-body text-sm text-petal-ink-soft leading-relaxed">
                          {iss.description}
                        </p>
                      )}
                      {iss.context && (
                        <p className="font-body text-xs text-petal-muted leading-relaxed">
                          {iss.context}
                        </p>
                      )}

                      {iss.underlyingNeeds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {iss.underlyingNeeds.map((need, idx) => (
                            <span
                              key={idx}
                              className="inline-flex items-center rounded-full bg-petal-sage/15 text-petal-sage-deep font-body text-[11px] px-2.5 py-0.5"
                            >
                              {need}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Source conversation link + any merged supporting conversations */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <span className="font-body text-[11px] text-petal-muted">
                          {tr('來源對話：', 'Source: ')}
                        </span>
                        {renderEventLink(iss.sourceEventId, iss.sourceEventTitle, `src-${iss.id}`)}
                        {iss.supportingConversations.map((sc) =>
                          renderEventLink(sc.eventId, sc.eventTitle, `sup-${iss.id}-${sc.eventId}`)
                        )}
                      </div>

                      {iss.supportingConversations.some((sc) => sc.context) && (
                        <div className="rounded-lg bg-petal-cream-2/60 px-3 py-2 space-y-1">
                          <div className="font-body text-[10px] uppercase tracking-[0.12em] text-petal-sage-deep">
                            {tr('補充對話脈絡', 'Supporting context from later conversations')}
                          </div>
                          {iss.supportingConversations
                            .filter((sc) => sc.context)
                            .map((sc) => (
                              <p key={sc.eventId} className="font-body text-xs text-petal-ink-soft">
                                ・<span className="font-medium">{sc.eventTitle}：</span>
                                {sc.context}
                              </p>
                            ))}
                        </div>
                      )}

                      <div className="flex items-center gap-3 pt-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => startIssueEdit(iss)}
                          className="inline-flex items-center gap-1 font-body text-xs text-petal-muted hover:text-petal-ink"
                        >
                          <Edit3 className="w-3 h-3" />
                          {tr('編輯', 'Edit')}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => dismissIssue(iss.id)}
                          className="inline-flex items-center gap-1 font-body text-xs text-petal-muted hover:text-petal-rose-deep"
                        >
                          <Trash2 className="w-3 h-3" />
                          {tr('移出摘要', 'Remove')}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

// Compact read-only summary block for the dedicated therapist's Session Pane
// (DedicatedSpace.tsx), giving the human counselor both Level 2 recurring themes
// and Level 1 confirmed unresolved issues with their original event references.
export const CounselingAgendaReadOnly: React.FC<{
  issues: CounselingIssue[];
  patterns: RecurringPattern[];
}> = ({ issues, patterns }) => {
  if (issues.length === 0 && patterns.length === 0) return null;

  return (
    <div className="space-y-3 mb-3" data-testid="dedicated-counseling-agenda">
      {patterns.length > 0 && (
        <div className="rounded-md border border-petal-sage/40 bg-white p-3 space-y-2">
          <div className="inline-flex items-center gap-1.5 font-body text-[11px] font-medium uppercase tracking-[0.1em] text-petal-sage-deep">
            <Repeat className="w-3.5 h-3.5" />
            {tr('反覆出現的主題與需求', 'Recurring themes')}
          </div>
          {patterns.map((p) => (
            <div key={p.id} className="border-t border-petal-rule/60 pt-2 first:border-t-0 first:pt-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-body text-xs font-medium text-petal-ink">{p.title}</span>
                <span className="shrink-0 font-body text-[10px] text-petal-muted">
                  {tr(`跨 ${p.frequency} 段對話`, `${p.frequency} conversations`)}
                </span>
              </div>
              {p.description && <p className="font-body text-xs text-petal-ink-soft">{p.description}</p>}
              {p.linkedConversations.length > 0 && (
                <p className="font-body text-[11px] text-petal-muted">
                  {tr('相關對話：', 'Related: ')}
                  {p.linkedConversations.map((c) => c.title).join(tr('、', ', '))}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {issues.length > 0 && (
        <div className="rounded-md border border-petal-rule bg-white p-3 space-y-2">
          <div className="inline-flex items-center gap-1.5 font-body text-[11px] font-medium uppercase tracking-[0.1em] text-petal-rose-deep">
            <BookmarkCheck className="w-3.5 h-3.5" />
            {tr('已確認的未解議題', 'Confirmed unresolved issues')}
          </div>
          {issues.map((iss) => (
            <div key={iss.id} className="border-t border-petal-rule/60 pt-2 first:border-t-0 first:pt-0 space-y-0.5">
              <div className="font-body text-xs font-medium text-petal-ink">{iss.title}</div>
              {iss.description && <p className="font-body text-xs text-petal-ink-soft">{iss.description}</p>}
              {iss.sourceEventTitle && (
                <p className="font-body text-[11px] text-petal-muted">
                  {tr('來源對話：', 'Source: ')}{iss.sourceEventTitle}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default CounselingIssuesSection;
