import React, { useState, useEffect, useCallback } from 'react';
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  Edit3,
  GitMerge,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { apiService, type CounselingIssue } from '../services/api';
import type { Notification } from './ErrorNotification';
import { tr } from '../i18n/tr';

interface Props {
  eventId: string;
  showNotification: (n: Omit<Notification, 'id'>) => void;
}

const SuggestedIssuesPanel: React.FC<Props> = ({ eventId, showNotification }) => {
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [extractionStatus, setExtractionStatus] = useState<string | null>(null);
  const [issues, setIssues] = useState<CounselingIssue[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Inline editor state for a single card at a time.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editContext, setEditContext] = useState('');

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiService.getEventIssues(eventId);
      setExtractionStatus(res.extractionStatus);
      setIssues(res.issues);
    } catch {
      // Non-blocking: a resolved conversation should still render cleanly.
      setExtractionStatus('failed');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    load();
  }, [load]);

  // If automatic post-completion extraction is still running in the background,
  // re-check quietly once it settles instead of starting a duplicate extraction.
  useEffect(() => {
    if (extractionStatus !== 'extracting') return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      if (attempts > 4) {
        window.clearInterval(timer);
        return;
      }
      load(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [extractionStatus, load]);

  const notifyCounselingSummaryUpdated = () => {
    window.dispatchEvent(new CustomEvent('twogether:counseling-issues-updated'));
  };

  const handleRetry = async () => {
    setRetrying(true);
    try {
      const res = await apiService.retryEventIssueExtraction(eventId);
      setExtractionStatus(res.extractionStatus);
      setIssues(res.issues);
      if (res.issues.some((i) => i.status === 'suggested')) {
        setExpanded(true);
      }
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('暫時無法整理議題', 'Couldn\'t check topics'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again in a moment'),
        duration: 4000,
      });
    } finally {
      setRetrying(false);
    }
  };

  const startEdit = (issue: CounselingIssue) => {
    setEditingId(issue.id);
    setEditTitle(issue.title);
    setEditDescription(issue.description);
    setEditContext(issue.context);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditTitle('');
    setEditDescription('');
    setEditContext('');
  };

  const saveEdit = async (issueId: string) => {
    const title = editTitle.trim();
    if (!title) {
      showNotification({
        type: 'warning',
        title: tr('請填寫議題名稱', 'Title required'),
        message: tr('議題名稱不能為空', 'Topic title cannot be empty'),
        duration: 3000,
      });
      return;
    }
    setBusyId(issueId);
    try {
      const updated = await apiService.editCounselingIssue(issueId, {
        title,
        description: editDescription.trim(),
        context: editContext.trim(),
      });
      setIssues((prev) => prev.map((i) => (i.id === issueId ? updated : i)));
      cancelEdit();
      notifyCounselingSummaryUpdated();
      showNotification({
        type: 'success',
        title: tr('已更新議題內容', 'Topic updated'),
        message: tr('確認無誤後即可加入諮商摘要', 'You can now add it to your Counseling Summary'),
        duration: 2500,
      });
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法儲存編輯', 'Couldn\'t save changes'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirm = async (issue: CounselingIssue, mergeIntoIssueId?: string | null) => {
    setBusyId(issue.id);
    try {
      const isEditingThis = editingId === issue.id;
      const payload = mergeIntoIssueId
        ? {
            mergeIntoIssueId,
            context: isEditingThis ? editContext.trim() : issue.context,
          }
        : isEditingThis
          ? {
              title: editTitle.trim() || issue.title,
              description: editDescription.trim(),
              context: editContext.trim(),
            }
          : {};

      const res = await apiService.confirmCounselingIssue(issue.id, payload);
      if (isEditingThis) cancelEdit();
      notifyCounselingSummaryUpdated();

      if (res.alreadyConfirmed) {
        setIssues((prev) =>
          prev.map((i) => (i.id === issue.id ? { ...i, status: res.merged ? ('dismissed' as const) : ('confirmed' as const) } : i))
        );
        showNotification({
          type: 'info',
          title: tr('議題已在諮商摘要中', 'Already in Counseling Summary'),
          message: tr('這個議題已經加入諮商摘要了，不會重複建立。', 'This topic is already in your Counseling Summary — no duplicate created.'),
          duration: 3000,
        });
      } else if (res.merged) {
        // Merged into an existing Counseling Summary issue: clear suggestion card.
        setIssues((prev) =>
          prev.map((i) => (i.id === issue.id ? { ...i, status: 'dismissed' as const } : i))
        );
        showNotification({
          type: 'success',
          title: tr('已併入既有諮商議題', 'Added as supporting context'),
          message: tr('已將這次對話脈絡附加到既有議題，不重複建立項目。', 'Attached this conversation as supporting context without creating a duplicate.'),
          duration: 3500,
        });
      } else {
        setIssues((prev) => prev.map((i) => (i.id === issue.id ? res.issue : i)));
        showNotification({
          type: 'success',
          title: tr('已加入諮商摘要', 'Added to Counseling Summary'),
          message: tr('下次與心理師會談時，可以在「心理諮商 → 諮商摘要」直接查看與回到這段對話。', 'You can review this topic and jump back to this conversation in Counseling Summary.'),
          duration: 3500,
        });
      }
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('加入失敗', 'Couldn\'t add topic'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3500,
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleDismiss = async (issueId: string) => {
    setBusyId(issueId);
    try {
      const updated = await apiService.dismissCounselingIssue(issueId);
      setIssues((prev) => prev.map((i) => (i.id === issueId ? updated : i)));
      if (editingId === issueId) cancelEdit();
      notifyCounselingSummaryUpdated();
    } catch (err) {
      showNotification({
        type: 'error',
        title: tr('無法略過', 'Couldn\'t dismiss'),
        message: err instanceof Error ? err.message : tr('請稍後再試', 'Please try again'),
        duration: 3000,
      });
    } finally {
      setBusyId(null);
    }
  };

  const suggested = issues.filter((i) => i.status === 'suggested');
  const confirmed = issues.filter((i) => i.status === 'confirmed');

  if (loading) {
    return null;
  }

  // Transient extraction failure — quiet retry option.
  if (extractionStatus === 'failed' && suggested.length === 0 && confirmed.length === 0) {
    return (
      <div
        data-testid="suggested-issues-retry-card"
        className="rounded-2xl border border-petal-rule bg-petal-cream px-4 py-3 flex items-center justify-between gap-3"
      >
        <p className="font-body text-xs text-petal-muted">
          {tr('未能自動整理這段對話中可能值得帶去諮商的議題。', 'We couldn\'t check for counseling topics from this conversation yet.')}
        </p>
        <button
          type="button"
          onClick={handleRetry}
          disabled={retrying}
          data-testid="suggested-issues-retry-button"
          className="shrink-0 inline-flex items-center gap-1.5 rounded-full border border-petal-rule bg-white px-3 py-1.5 font-body text-xs text-petal-ink hover:border-petal-ink disabled:opacity-50"
        >
          {retrying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          {tr('重新整理', 'Try again')}
        </button>
      </div>
    );
  }

  // Edge Case 1 & 2: no unresolved issues and none confirmed → unobtrusive (render nothing).
  if (suggested.length === 0 && confirmed.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="suggested-issues-panel"
      className="rounded-2xl border border-petal-rose-soft/70 bg-petal-cream p-4 space-y-3"
    >
      {suggested.length > 0 ? (
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
          <div className="space-y-0.5">
            <div className="inline-flex items-center gap-1.5 font-body text-xs font-medium text-petal-rose-deep">
              <Sparkles className="w-3.5 h-3.5" strokeWidth={1.5} />
              {tr('值得帶去諮商的建議議題', 'Suggested counseling topics')}
            </div>
            <p className="font-body text-sm text-petal-ink leading-relaxed">
              {tr(
                '我們注意到這段對話裡有幾個可能值得和心理師討論的議題，要檢視看看嗎？',
                'We noticed a few topics from this conversation that might be worth discussing with your counselor. Would you like to review them?'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            data-testid="suggested-issues-review-toggle"
            className="shrink-0 self-start sm:self-center inline-flex items-center gap-1.5 rounded-full bg-petal-rose-deep text-white font-body text-xs font-medium px-3.5 py-2 shadow-sm hover:opacity-90 transition"
          >
            {expanded
              ? tr('收合建議', 'Hide suggestions')
              : tr(`檢視建議（${suggested.length}）`, `Review (${suggested.length})`)}
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-body text-xs font-medium text-petal-sage-deep">
            <Check className="w-3.5 h-3.5" strokeWidth={2} />
            {tr(`已從這段對話加入 ${confirmed.length} 個議題到諮商摘要`, `${confirmed.length} topic${confirmed.length === 1 ? '' : 's'} from this conversation added to Counseling Summary`)}
          </span>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="font-body text-xs text-petal-muted hover:text-petal-ink"
          >
            {expanded ? tr('收合', 'Hide') : tr('查看', 'View')}
          </button>
        </div>
      )}

      {expanded && (
        <div className="space-y-3 pt-1" data-testid="suggested-issues-list">
          {suggested.map((issue) => {
            const isEditing = editingId === issue.id;
            const isBusy = busyId === issue.id;

            return (
              <div
                key={issue.id}
                data-testid="suggested-issue-card"
                className="rounded-xl border border-petal-rule bg-white p-4 space-y-2.5"
              >
                {isEditing ? (
                  <div className="space-y-2.5" data-testid="suggested-issue-editor">
                    <div>
                      <label className="block font-body text-[11px] text-petal-muted mb-1">
                        {tr('議題標題', 'Topic title')}
                      </label>
                      <input
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        maxLength={160}
                        data-testid="suggested-issue-edit-title"
                        className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-petal-cream-2/50 focus:border-petal-ink focus:outline-none font-body text-sm text-petal-ink"
                      />
                    </div>
                    <div>
                      <label className="block font-body text-[11px] text-petal-muted mb-1">
                        {tr('議題說明', 'Description')}
                      </label>
                      <textarea
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                        maxLength={1000}
                        rows={2}
                        data-testid="suggested-issue-edit-description"
                        className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-petal-cream-2/50 focus:border-petal-ink focus:outline-none font-body text-xs text-petal-ink resize-none"
                      />
                    </div>
                    <div>
                      <label className="block font-body text-[11px] text-petal-muted mb-1">
                        {tr('對話脈絡', 'Context')}
                      </label>
                      <textarea
                        value={editContext}
                        onChange={(e) => setEditContext(e.target.value)}
                        maxLength={1000}
                        rows={2}
                        data-testid="suggested-issue-edit-context"
                        className="w-full px-3 py-1.5 rounded-lg border border-petal-rule bg-petal-cream-2/50 focus:border-petal-ink focus:outline-none font-body text-xs text-petal-ink resize-none"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => saveEdit(issue.id)}
                        data-testid="suggested-issue-save-edit"
                        className="inline-flex items-center gap-1 rounded-full bg-petal-ink text-white font-body text-xs px-3 py-1.5 hover:opacity-90 disabled:opacity-50"
                      >
                        {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                        {tr('儲存修改', 'Save changes')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={cancelEdit}
                        className="rounded-full border border-petal-rule px-3 py-1.5 font-body text-xs text-petal-ink-soft hover:text-petal-ink"
                      >
                        {tr('取消', 'Cancel')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="font-display text-base text-petal-ink leading-snug">
                      {issue.title}
                    </div>
                    {issue.description && (
                      <p className="font-body text-sm text-petal-ink-soft leading-relaxed">
                        {issue.description}
                      </p>
                    )}
                    {issue.context && (
                      <div className="rounded-lg bg-petal-cream-2/60 px-3 py-2">
                        <div className="font-body text-[10px] uppercase tracking-[0.12em] text-petal-sage-deep mb-0.5">
                          {tr('對話脈絡', 'Context')}
                        </div>
                        <p className="font-body text-xs text-petal-ink-soft leading-relaxed">
                          {issue.context}
                        </p>
                      </div>
                    )}
                    {issue.underlyingNeeds.length > 0 && (
                      <div>
                        <div className="font-body text-[10px] uppercase tracking-[0.12em] text-petal-muted mb-1">
                          {tr('可能反映的底層需求（參考假設）', 'Possible underlying needs (hypotheses)')}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {issue.underlyingNeeds.map((need, idx) => (
                            <span
                              key={idx}
                              className="inline-flex items-center rounded-full bg-petal-sage/15 text-petal-sage-deep font-body text-xs px-2.5 py-0.5"
                            >
                              {need}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Duplicate overlap notice */}
                    {issue.duplicateOf && (
                      <div
                        data-testid="suggested-issue-duplicate-notice"
                        className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2.5 space-y-2"
                      >
                        <div className="font-body text-xs text-amber-900 leading-relaxed">
                          <span className="font-medium">
                            {issue.duplicateOf.isExactDuplicate
                              ? tr('諮商摘要裡已有相同議題：', 'This exact topic is already in Counseling Summary: ')
                              : tr('諮商摘要裡已有相似議題：', 'Similar topic already in Counseling Summary: ')}
                          </span>
                          「{issue.duplicateOf.title}」
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleConfirm(issue, issue.duplicateOf!.id)}
                            data-testid="suggested-issue-merge-duplicate"
                            className="inline-flex items-center gap-1 rounded-full bg-amber-700 text-white font-body text-xs font-medium px-3 py-1.5 hover:opacity-90 disabled:opacity-50"
                          >
                            {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitMerge className="w-3.5 h-3.5" />}
                            {tr('併入既有議題作為補充脈絡', 'Add as supporting context')}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Card actions: Add to Counseling Summary / Edit / Dismiss */}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {!issue.duplicateOf?.isExactDuplicate && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleConfirm(issue)}
                          data-testid="suggested-issue-confirm"
                          className="inline-flex items-center gap-1.5 rounded-full bg-petal-rose-deep text-white font-body text-xs font-medium px-3.5 py-1.5 shadow-sm hover:opacity-90 disabled:opacity-50"
                        >
                          {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BookmarkPlus className="w-3.5 h-3.5" />}
                          {issue.duplicateOf
                            ? tr('仍另建獨立議題', 'Add as separate topic')
                            : tr('加入諮商摘要', 'Add to Counseling Summary')}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => startEdit(issue)}
                        data-testid="suggested-issue-edit"
                        className="inline-flex items-center gap-1 rounded-full border border-petal-rule bg-petal-cream-2/50 px-3 py-1.5 font-body text-xs text-petal-ink-soft hover:text-petal-ink disabled:opacity-50"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        {tr('編輯', 'Edit')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleDismiss(issue.id)}
                        data-testid="suggested-issue-dismiss"
                        className="inline-flex items-center gap-1 rounded-full border border-transparent px-3 py-1.5 font-body text-xs text-petal-muted hover:text-petal-ink disabled:opacity-50"
                      >
                        <X className="w-3.5 h-3.5" />
                        {tr('略過', 'Dismiss')}
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}

          {confirmed.length > 0 && (
            <div className="space-y-1.5 pt-1" data-testid="suggested-issues-confirmed-list">
              <div className="font-body text-[11px] text-petal-sage-deep font-medium">
                {tr('已加入諮商摘要', 'Added to Counseling Summary')}
              </div>
              {confirmed.map((issue) => (
                <div
                  key={issue.id}
                  data-testid="suggested-issue-confirmed-item"
                  className="rounded-xl border border-petal-sage/40 bg-petal-sage/10 px-3.5 py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-body text-sm font-medium text-petal-ink truncate">{issue.title}</div>
                    {issue.description && (
                      <div className="font-body text-xs text-petal-ink-soft line-clamp-1">{issue.description}</div>
                    )}
                  </div>
                  <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-petal-sage-deep text-white font-body text-[11px] px-2.5 py-0.5">
                    <Check className="w-3 h-3" />
                    {tr('已加入', 'Added')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SuggestedIssuesPanel;
