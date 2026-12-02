// Device mirrors of an in-app notification: LINE + Web Push (手機推播).
//
// Every place that writes a `notifications` row calls this right after, so a
// new delivery channel is added here once instead of at ~15 call sites. Both
// channels are fire-and-forget, gated by the recipient's own opt-in (LINE
// linked + enabled; a push subscription on at least one device), and never
// throw — a delivery failure must never fail the user's action.
//
//   line  – the full LINE text (omit to skip LINE for this notification)
//   title – push title (lock-screen bold line)
//   body  – push body: the actual content, so the notification alone tells
//           the story
//   url   – where tapping the push lands (e.g. `/?event=<id>`)
//   tag   – optional: newer pushes with the same tag replace older ones

const lineService = require('./lineService');
const webPushService = require('./webPushService');

function mirrorToDevices(db, userId, { line, title, body, url, tag } = {}) {
  if (!userId) return;
  if (line) lineService.pushToUserIfLinked(db, userId, line);
  if (title) webPushService.pushToUser(db, userId, { title, body, url, tag });
}

module.exports = { mirrorToDevices };
