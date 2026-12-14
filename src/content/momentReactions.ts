import type { MomentReactionKey } from '../services/api';
import { tr } from '../i18n/tr';

// 快速回應 on a 親密記錄. Keys must match MOMENT_REACTIONS in
// routes/love-moments.js (which also keeps the emoji for the notification).
//
// History, so nobody undoes it by accident: this started as four bare words
// (nobody saw they were tappable), then four outlined pills (still read as
// tags, not buttons, and the 2x2 grid ate a third of every row). Now it follows
// the pattern people already know from Facebook / Threads: one clear 回應
// button under each record that opens an emoji tray. The emoji carries the
// affordance and the feeling; the word under it keeps the meaning exact.
export const MOMENT_REACTIONS: { key: MomentReactionKey; emoji: string; label: string }[] = [
  { key: 'love', emoji: '❤️', label: tr('愛你', 'Love you') },
  { key: 'fire', emoji: '🔥', label: tr('意猶未盡', 'Want more') },
  { key: 'hug', emoji: '🤗', label: tr('想再抱一次', 'Hug again') },
  { key: 'memorable', emoji: '✨', label: tr('很難忘', 'Memorable') },
];

export const reactionMeta = (key: MomentReactionKey | string | null | undefined) =>
  MOMENT_REACTIONS.find((r) => r.key === key) || null;
