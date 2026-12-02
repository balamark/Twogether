/* Twogether service worker — 手機推播 (Web Push) only.
 *
 * Deliberately has NO fetch handler: it never caches or intercepts requests,
 * so it can't serve a stale bundle after a deploy. It exists to receive pushes
 * (services/webPushService.js) and open the right screen when one is tapped.
 *
 * iOS rules this follows: every push shows a notification (iOS revokes the
 * subscription after pushes that show nothing), and notifications carry only
 * a title + body (iOS ignores actions and images).
 *
 * Served from the site root with Cache-Control: no-cache (server.js static
 * handler) so updates reach browsers on the next check.
 */

self.addEventListener('install', () => {
  self.skipWaiting();
});

// No clients.claim(): pushes reach the registration whether or not a page is
// controlled, and notificationclick looks at uncontrolled windows too. Taking
// control of open pages buys nothing and, in WebKit, moves their requests
// under the worker (which also bypasses Playwright's page.route mocks).

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Twogether';
  const options = {
    body: data.body || '',
    icon: '/images/icon-192.png',
    badge: '/images/badge-96.png',
    data: { url: data.url || '/' },
  };
  if (data.tag) {
    options.tag = data.tag;
    // A newer reply in the same thread should still buzz the phone.
    options.renotify = true;
  }

  const work = [self.registration.showNotification(title, options)];
  // App icon badge (iOS 16.4+ Home Screen apps, Android, desktop PWAs).
  if (typeof data.badge === 'number' && self.navigator && 'setAppBadge' in self.navigator) {
    work.push(
      (data.badge > 0 ? self.navigator.setAppBadge(data.badge) : self.navigator.clearAppBadge()).catch(() => {})
    );
  }
  event.waitUntil(Promise.all(work));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
  if (target.origin !== self.location.origin) target.href = self.location.origin + '/';

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((c) => new URL(c.url).origin === self.location.origin);
    if (existing) {
      // Deep links (?event=…) are read on page load, so navigate the open
      // app to the target, then bring it to the front.
      try {
        if (target.pathname + target.search !== '/' && 'navigate' in existing) {
          await existing.navigate(target.href);
        }
      } catch { /* navigate can reject on uncontrolled clients; focus anyway */ }
      return existing.focus();
    }
    return self.clients.openWindow(target.href);
  })());
});
