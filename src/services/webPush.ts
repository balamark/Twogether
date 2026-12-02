// 手機推播 (Web Push) on the client: environment detection, service worker
// registration, and subscribe / unsubscribe. The server side is
// services/webPushService.js + routes/push.js; the worker is public/sw.js.
//
// iPhone/iPad: Web Push exists only on iOS 16.4+, and only inside a Home
// Screen web app (opened from the icon, not a Safari tab). LINE / Facebook /
// Instagram in-app browsers can't add to the Home Screen at all, and links in
// our LINE pushes open there, so they get their own "open in Safari" step.

export type PushEnvironment =
  | 'ready' // can ask for permission right now
  | 'in-app-browser' // LINE/FB/IG webview: open in Safari/Chrome first
  | 'ios-needs-install' // iOS Safari tab: add to Home Screen, open from the icon
  | 'ios-too-old' // iOS before 16.4
  | 'unsupported'; // any other browser without the Push API

export function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  // iPadOS 13+ reports a Mac UA; touch support gives it away.
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1);
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches);
}

export function isInAppBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /\bLine\/|FBAN|FBAV|Instagram|MicroMessenger/i.test(navigator.userAgent || '');
}

function iosVersion(): [number, number] | null {
  const m = /OS (\d+)[_.](\d+)/.exec(navigator.userAgent || '');
  if (m) return [Number(m[1]), Number(m[2])];
  // iPadOS desktop UA carries the Safari version instead (Version/17.2).
  const v = /Version\/(\d+)\.(\d+)/.exec(navigator.userAgent || '');
  return v ? [Number(v[1]), Number(v[2])] : null;
}

export function pushApiAvailable(): boolean {
  return typeof window !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && 'Notification' in window;
}

export function detectPushEnvironment(): PushEnvironment {
  if (isInAppBrowser()) return 'in-app-browser';
  if (isIos()) {
    const v = iosVersion();
    if (v && (v[0] < 16 || (v[0] === 16 && v[1] < 4))) return 'ios-too-old';
    if (!isStandalone()) return 'ios-needs-install';
  }
  return pushApiAvailable() ? 'ready' : 'unsupported';
}

export function pushPlatform(): 'ios' | 'android' | 'desktop' | 'other' {
  if (isIos()) return 'ios';
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'android';
  if (/Macintosh|Windows|Linux|CrOS/i.test(ua)) return 'desktop';
  return 'other';
}

export function notificationPermission(): NotificationPermission | 'unsupported' {
  return typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';
}

/** Register public/sw.js once per page load. Safe to call anywhere. */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return Promise.resolve(null);
  return navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
    console.warn('[push] service worker registration failed', err);
    return null;
  });
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration('/');
  return existing || registerServiceWorker();
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushApiAvailable()) return null;
  try {
    const reg = await registration();
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch {
    return null;
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export class PushPermissionError extends Error {
  permission: NotificationPermission;
  constructor(permission: NotificationPermission) {
    super(`notification permission ${permission}`);
    this.permission = permission;
  }
}

/**
 * Ask for permission and create a push subscription for this device.
 * MUST be called straight from a tap handler: iOS only shows the permission
 * prompt during a user gesture, so nothing is awaited before asking.
 */
export async function subscribeThisDevice(publicKey: string): Promise<PushSubscriptionJSON> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new PushPermissionError(permission);
  const reg = (await registration()) || (await navigator.serviceWorker.ready);
  let sub = await reg.pushManager.getSubscription();
  // A subscription made with an old VAPID key can't receive our pushes.
  const key = urlBase64ToUint8Array(publicKey);
  const existingKey = sub?.options?.applicationServerKey;
  if (sub && existingKey && !sameKey(new Uint8Array(existingKey), key)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return sub.toJSON();
}

function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Drop this device's browser subscription; returns its endpoint (for the server) if there was one. */
export async function unsubscribeThisDevice(): Promise<string | null> {
  const sub = await currentSubscription();
  if (!sub) return null;
  const endpoint = sub.endpoint;
  await sub.unsubscribe().catch(() => {});
  return endpoint;
}

/** Clear the app-icon badge (set by sw.js from the unread count) once the user is looking at the app. */
export function clearAppBadge(): void {
  const nav = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
  if (typeof nav.clearAppBadge === 'function') nav.clearAppBadge().catch(() => {});
}
