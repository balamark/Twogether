import React, { useEffect, useRef, useState } from 'react';
import { MessageCircle, SmilePlus, X } from 'lucide-react';
import { formatRelativeOrDate } from '../utils/datetime';
import type { MomentReactionKey } from '../services/api';
import type { IntimateRecord } from '../App';
import AutoGrowTextarea from './AutoGrowTextarea';
import { tr } from '../i18n/tr';
import { MOMENT_REACTIONS, reactionMeta } from '../content/momentReactions';

// The 回應 bar under a 親密記錄 (list row) and in its detail view. The
// reactions themselves live in src/content/momentReactions.ts.

// Matches NOTE_MAX in routes/love-moments.js and the note column in migration 086.
const NOTE_MAX = 80;

export type MomentResponsePatch = { reaction?: MomentReactionKey | null; note?: string | null };

interface MomentResponseBarProps {
  record: IntimateRecord;
  partnerConnected: boolean;
  /** Display name for the other half, used in the "TA 說" line. */
  partnerNickname: string;
  /** 'row' is the compact strip under a list row; 'detail' adds the note editor. */
  variant: 'row' | 'detail';
  /** Sends a partial update. Resolves once the server has reconciled. */
  onRespond: (record: IntimateRecord, patch: MomentResponsePatch) => Promise<void>;
  /** Row variant: the 說一句 button opens the record with the note editor open. */
  onOpenNote?: () => void;
  /** Detail variant: open with the note editor already showing. */
  initialEditingNote?: boolean;
  /** Row variant: the partner's response arrived since you last looked. */
  partnerResponseIsNew?: boolean;
  /** Detail variant only: CTA for the unpaired gate. */
  onInvitePartner?: () => void;
  timezone: string;
}

const MomentResponseBar: React.FC<MomentResponseBarProps> = ({
  record,
  partnerConnected,
  partnerNickname,
  variant,
  onRespond,
  onOpenNote,
  initialEditingNote = false,
  partnerResponseIsNew = false,
  onInvitePartner,
  timezone,
}) => {
  const [busy, setBusy] = useState(false);
  const [editingNote, setEditingNote] = useState(initialEditingNote);
  const [draft, setDraft] = useState('');
  const [trayOpen, setTrayOpen] = useState(false);
  // Bumped on every pick so the chosen emoji replays its little pop.
  const [popKey, setPopKey] = useState(0);
  const rowRef = useRef<HTMLDivElement>(null);

  const mine = record.myResponse ?? null;
  const theirs = record.partnerResponse ?? null;

  // Reopening the editor should start from whatever is saved now, not from a
  // stale draft left over from another record.
  useEffect(() => {
    if (!editingNote) setDraft(mine?.note || '');
  }, [editingNote, mine?.note]);

  // The row's tray closes on a tap anywhere else, like every emoji picker.
  useEffect(() => {
    if (!trayOpen) return;
    const onDown = (e: PointerEvent) => {
      if (rowRef.current && !rowRef.current.contains(e.target as Node)) setTrayOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [trayOpen]);

  // Nothing to respond with, and nobody to respond to. Rather than showing dead
  // buttons, the detail view explains why and offers the way out (playbook §R1);
  // the list row stays clean.
  if (!partnerConnected) {
    if (variant === 'row') return null;
    return (
      <div
        className="rounded-md border border-dashed border-petal-rule px-4 py-3"
        data-testid={`moment-response-gate-${record.id}`}
      >
        <p className="font-body text-sm text-petal-ink">{tr('還沒配對，這則記錄只有你看得到。', 'Not paired yet, so only you can see this record.')}</p>
        <p className="font-body text-xs text-petal-ink-soft mt-1 leading-relaxed">
          {tr('你還是可以先把心情記下來；配對之後，你們就能互相回應這些時光。', 'You can still note how you feel. Once you pair, you can respond to each other\'s moments.')}
        </p>
        {onInvitePartner && (
          <button
            type="button"
            onClick={onInvitePartner}
            data-testid={`moment-response-invite-${record.id}`}
            className="mt-3 px-4 py-2 rounded-full bg-petal-rose-deep text-white text-sm font-medium shadow-sm hover:opacity-90 active:scale-[0.98] transition"
          >
            {tr('邀請另一半', 'Invite your partner')}
          </button>
        )}
      </div>
    );
  }

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  const send = async (patch: MomentResponsePatch) => {
    setBusy(true);
    try {
      await onRespond(record, patch);
    } finally {
      setBusy(false);
    }
  };

  // Optimistic (playbook §R7): the parent fills the button before the server
  // answers, so the tray closes at once rather than waiting on the network.
  const pick = (key: MomentReactionKey) => {
    setTrayOpen(false);
    setPopKey((k) => k + 1);
    void send({ reaction: key });
  };

  const myMeta = reactionMeta(mine?.reaction);
  const theirMeta = reactionMeta(theirs?.reaction);
  const theirName = theirs?.nickname || partnerNickname || tr('對方', 'Partner');

  // The emoji tray. In the row it opens under the 回應 button; in the detail
  // view there's room, so it's always out. Tapping the one you already chose
  // takes it back (the server toggles the same way).
  const tray = (
    <div
      role="group"
      aria-label={tr('選一個回應', 'Pick a response')}
      data-testid={`moment-reaction-tray-${record.id}`}
      className={`inline-flex items-stretch gap-1 rounded-2xl border border-petal-rule bg-white p-1.5 ${
        variant === 'row' ? 'shadow-petal animate-guest-pop origin-top-left' : ''
      }`}
    >
      {MOMENT_REACTIONS.map(({ key, emoji, label }) => {
        const active = mine?.reaction === key;
        return (
          <button
            key={key}
            type="button"
            onClick={(e) => { stop(e); pick(key); }}
            aria-pressed={active}
            aria-label={label}
            data-testid={`moment-reaction-${key}-${record.id}`}
            className={`group/r flex min-w-[56px] flex-col items-center gap-1 rounded-xl px-1.5 py-1.5 transition-colors ${
              active ? 'bg-petal-rose-soft/60' : 'hover:bg-petal-cream-2 active:bg-petal-cream-2'
            }`}
          >
            <span
              aria-hidden
              className="text-[26px] leading-none transition-transform duration-150 group-hover/r:scale-125 group-active/r:scale-90"
            >
              {emoji}
            </span>
            <span
              className={`font-body text-[11px] leading-tight whitespace-nowrap ${
                active ? 'text-petal-rose-deep font-medium' : 'text-petal-ink-soft'
              }`}
            >
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );

  // What the other half said, as a little chat bubble with their emoji — the
  // part of the record that used to be a pale one-line pill nobody noticed.
  const partnerBubble = theirs && (
    <div
      className={`flex items-start gap-2.5 rounded-2xl px-3 py-2.5 ${
        partnerResponseIsNew ? 'bg-petal-rose-soft/70 ring-1 ring-petal-rose/50' : 'bg-petal-rose-soft/40'
      }`}
      data-testid={`moment-response-partner-${record.id}`}
    >
      <span aria-hidden className="text-xl leading-none mt-0.5">{theirMeta?.emoji ?? '💌'}</span>
      <div className="min-w-0 flex-1">
        <p className="font-body text-[13px] text-petal-ink leading-snug">
          <span className="font-medium">{theirName}</span>
          {theirs.reaction
            ? tr(`：「${theirMeta?.label ?? '心意'}」`, `: "${theirMeta?.label ?? 'love'}"`)
            : tr(' 說', ' said')}
          {partnerResponseIsNew && (
            <span className="ml-1.5 inline-block rounded-full bg-petal-rose-deep px-1.5 py-px align-middle font-body text-[10px] font-medium text-white">
              {tr('新', 'New')}
            </span>
          )}
        </p>
        {theirs.note && (
          <p className="font-body text-[13px] text-petal-ink-soft leading-relaxed mt-0.5 break-words">
            {theirs.note}
          </p>
        )}
        <p className="font-body text-[11px] text-petal-muted mt-0.5">
          {formatRelativeOrDate(theirs.updated_at, timezone, { month: 'short', day: 'numeric' })}
        </p>
      </div>
    </div>
  );

  if (variant === 'row') {
    // The bubble and the gaps fall through to the row (which opens the record);
    // only the action bar and tray swallow the tap.
    return (
      <div className="mt-3 space-y-2" ref={rowRef}>
        {partnerBubble}
        {mine?.note && (
          <p
            className="font-body text-[12px] text-petal-muted leading-snug break-words"
            data-testid={`moment-response-mine-${record.id}`}
          >
            {tr('你說：', 'You said: ')}{mine.note}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2" onClick={stop}>
          <button
            type="button"
            onClick={() => setTrayOpen((o) => !o)}
            aria-expanded={trayOpen}
            data-testid={`moment-react-open-${record.id}`}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 font-body text-[13px] transition-colors active:scale-[0.97] ${
              myMeta
                ? 'border-petal-rose bg-petal-rose-soft/50 text-petal-rose-deep font-medium'
                : 'border-petal-rule bg-white text-petal-ink-soft hover:border-petal-rose hover:text-petal-ink'
            }`}
          >
            {myMeta ? (
              <span key={popKey} aria-hidden className="text-base leading-none animate-guest-pop">{myMeta.emoji}</span>
            ) : trayOpen ? (
              <X className="w-4 h-4" strokeWidth={1.75} />
            ) : (
              <SmilePlus className="w-4 h-4" strokeWidth={1.75} />
            )}
            {myMeta ? myMeta.label : tr('回應', 'React')}
          </button>
          {onOpenNote && (
            <button
              type="button"
              onClick={onOpenNote}
              data-testid={`moment-note-shortcut-${record.id}`}
              className="inline-flex items-center gap-1.5 rounded-full border border-petal-rule bg-white px-3.5 py-1.5 font-body text-[13px] text-petal-ink-soft transition-colors hover:border-petal-rose hover:text-petal-ink active:scale-[0.97]"
            >
              <MessageCircle className="w-4 h-4" strokeWidth={1.75} />
              {mine?.note ? tr('改一句', 'Edit note') : tr('說一句', 'Say something')}
            </button>
          )}
        </div>
        {trayOpen && <div onClick={stop}>{tray}</div>}
      </div>
    );
  }

  const overLimit = [...draft.trim()].length > NOTE_MAX;

  return (
    <div className="space-y-3" data-testid={`moment-response-detail-${record.id}`}>
      {partnerBubble}

      <div className="space-y-1.5">
        <p className="font-body text-xs text-petal-muted">
          {myMeta
            ? tr(`你回了「${myMeta.label}」，再點一次可以收回`, `You sent "${myMeta.label}". Tap it again to take it back`)
            : tr(`讓${theirName}知道你的感覺`, `Let ${theirName} know how it felt`)}
        </p>
        {tray}
      </div>

      {editingNote ? (
        <div className="space-y-2">
          <AutoGrowTextarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={NOTE_MAX}
            autoFocus
            placeholder={tr('想對 TA 說一句什麼？', 'Want to say something?')}
            data-testid={`moment-note-input-${record.id}`}
            className="w-full rounded-md border border-petal-rule bg-petal-cream px-3 py-2 font-body text-sm text-petal-ink placeholder:text-petal-muted focus:outline-none focus:border-petal-rose-deep resize-none min-h-[6.5rem] max-h-[40vh] overflow-y-auto"
          />
          <div className="flex items-center justify-between gap-3">
            <span className="font-body text-[11px] text-petal-muted">
              {[...draft.trim()].length}/{NOTE_MAX}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setEditingNote(false)}
                className="font-body text-xs text-petal-muted hover:text-petal-ink transition-colors"
              >
                {tr('取消', 'Cancel')}
              </button>
              <button
                type="button"
                disabled={busy || overLimit}
                onClick={async () => {
                  setEditingNote(false);
                  await send({ note: draft.trim() });
                }}
                data-testid={`moment-note-submit-${record.id}`}
                className="px-3 py-1.5 rounded-full bg-petal-rose-deep text-white font-body text-xs font-medium shadow-sm hover:opacity-90 active:scale-[0.98] transition disabled:opacity-50"
              >
                {tr('送出', 'Send')}
              </button>
            </div>
          </div>
        </div>
      ) : mine?.note ? (
        <div className="flex items-start justify-between gap-3">
          <p
            className="font-display italic font-light text-sm text-petal-ink-soft pl-3 border-l border-petal-rose-soft leading-relaxed min-w-0"
            data-testid={`moment-note-mine-${record.id}`}
          >
            "{mine.note}"
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setEditingNote(true)}
              className="font-body text-xs text-petal-muted hover:text-petal-ink transition-colors"
            >
              {tr('編輯', 'Edit')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void send({ note: '' })}
              className="font-body text-xs text-petal-muted hover:text-red-500 transition-colors disabled:opacity-50"
            >
              {tr('清除', 'Clear')}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setEditingNote(true)}
          data-testid={`moment-note-open-${record.id}`}
          className="inline-flex items-center gap-1.5 rounded-full border border-petal-rule bg-white px-3.5 py-1.5 font-body text-[13px] text-petal-ink-soft transition-colors hover:border-petal-rose hover:text-petal-ink"
        >
          <MessageCircle className="w-4 h-4" strokeWidth={1.75} />
          {tr('說一句話給 TA', 'Say something')}
          <span className="text-[11px] text-petal-muted">{tr(`（${NOTE_MAX} 字內）`, `(${NOTE_MAX} chars)`)}</span>
        </button>
      )}
    </div>
  );
};

export default MomentResponseBar;
