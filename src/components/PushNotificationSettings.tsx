import { useEffect, useState, type ReactNode } from 'react';
import { apiService, type PushDevice, type PushStatus } from '../services/api';
import { useCachedQuery, userKey } from '../services/queryCache';
import { tr } from '../i18n/tr';
import { isGuestActive } from '../guest/guestMode';
import {
  currentSubscription,
  detectPushEnvironment,
  isIos,
  notificationPermission,
  pushPlatform,
  PushPermissionError,
  subscribeThisDevice,
  unsubscribeThisDevice,
  type PushEnvironment,
} from '../services/webPush';

// 設定 → 手機推播. Mirrors the in-app inbox to this phone / browser through
// Web Push (server: routes/push.js). The hard part is iPhone: push only works
// from a Home Screen web app on iOS 16.4+, so most of this card is guiding the
// user to the one state where the 開啟 button can work. Console-logged for
// diagnosis (see memory: log every new feature).

interface NotificationInput {
  type: 'success' | 'error' | 'info' | 'warning';
  title: string;
  message: string;
  duration?: number;
}

const errMessage = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

function platformLabel(p: PushDevice['platform']): string {
  switch (p) {
    case 'ios': return tr('iPhone / iPad', 'iPhone / iPad');
    case 'android': return tr('Android 手機', 'Android phone');
    case 'desktop': return tr('電腦瀏覽器', 'Computer browser');
    default: return tr('其他裝置', 'Other device');
  }
}

function Steps({ items }: { items: string[] }) {
  return (
    <ol className="text-sm text-gray-700 space-y-1.5 list-decimal list-inside">
      {items.map((s) => <li key={s}>{s}</li>)}
    </ol>
  );
}

export default function PushNotificationSettings({
  showNotification,
}: {
  showNotification: (n: NotificationInput) => void;
}) {
  const status = useCachedQuery<PushStatus>(userKey('/push', 'status'), () => apiService.getPushStatus());
  useEffect(() => {
    if (status.error) console.error('[push] status load failed', status.error);
  }, [status.error]);

  const [env] = useState<PushEnvironment>(() => detectPushEnvironment());
  const [permission, setPermission] = useState(() => notificationPermission());
  const [myEndpoint, setMyEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    currentSubscription().then((sub) => { if (alive) setMyEndpoint(sub?.endpoint || null); });
    return () => { alive = false; };
  }, []);

  const guest = isGuestActive();
  const devices = status.data?.devices ?? [];
  const thisDeviceOn = !!myEndpoint && devices.some((d) => d.endpoint === myEndpoint);
  const otherDevices = devices.filter((d) => d.endpoint !== myEndpoint);
  const setDevices = (next: PushDevice[]) => status.mutate((prev) => ({ ...(prev as PushStatus), devices: next }));

  const enable = async () => {
    const publicKey = status.data?.publicKey;
    if (!publicKey) return;
    setBusy(true);
    console.info('[push] enable tapped', { env });
    try {
      // Straight from the tap: iOS only shows the prompt during a gesture.
      const sub = await subscribeThisDevice(publicKey);
      setPermission('granted');
      await apiService.subscribePush(sub, pushPlatform());
      setMyEndpoint(sub.endpoint || null);
      void status.refetch();
      showNotification({
        type: 'success',
        title: tr('已開啟手機推播', 'Push notifications on'),
        message: tr('另一半的回覆、邀請和提醒會即時送到這台裝置。', 'Your partner\'s replies, invitations and reminders will reach this device right away.'),
      });
    } catch (err) {
      if (err instanceof PushPermissionError) {
        setPermission(err.permission);
        console.info('[push] permission not granted', { permission: err.permission });
        showNotification({
          type: 'warning',
          title: tr('還沒有開啟通知權限', 'Notification permission not granted'),
          message: err.permission === 'denied'
            ? tr('你先前選了「不允許」。照著下方步驟到系統設定開啟後，再回來按一次。', 'You chose "Don\'t Allow" earlier. Follow the steps below to allow it in settings, then come back and tap again.')
            : tr('跳出詢問時請選「允許」，才收得到另一半的通知。', 'Choose "Allow" when asked so your partner\'s updates can reach you.'),
        });
      } else {
        console.error('[push] enable failed', err);
        showNotification({
          type: 'error',
          title: tr('無法開啟手機推播', 'Couldn\'t turn on push notifications'),
          message: errMessage(err, tr('請重新整理頁面後再試一次', 'Refresh the page and try again')),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  // Optimistic (playbook §R7): the device disappears now, comes back on failure.
  const removeDevice = async (device: PushDevice) => {
    const before = devices;
    setDevices(devices.filter((d) => d.id !== device.id));
    const isThis = device.endpoint === myEndpoint;
    if (isThis) setMyEndpoint(null);
    try {
      if (isThis) await unsubscribeThisDevice();
      await apiService.unsubscribePush({ id: device.id });
    } catch (err) {
      setDevices(before);
      if (isThis) setMyEndpoint(device.endpoint);
      showNotification({
        type: 'error',
        title: tr('無法關閉推播', 'Couldn\'t turn off push'),
        message: errMessage(err, tr('請稍後再試', 'Please try again in a moment')),
      });
    }
  };

  const sendTest = async () => {
    setBusy(true);
    try {
      await apiService.sendTestPush();
      showNotification({
        type: 'info',
        title: tr('測試通知已送出', 'Test notification sent'),
        message: tr('幾秒內沒收到的話，確認系統設定裡 Twogether 的通知沒有被關閉。', 'If nothing arrives in a few seconds, check that notifications for Twogether are allowed in your system settings.'),
      });
    } catch (err) {
      showNotification({
        type: 'warning',
        title: tr('測試通知沒有送出', 'Test notification not sent'),
        message: errMessage(err, tr('請關閉再重新開啟這台裝置的推播', 'Turn push off and on again on this device')),
      });
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText('https://twogether.fun/');
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  if (status.loading || !status.data?.configured) return null; // hide if push isn't set up

  let body: ReactNode;
  if (guest) {
    body = (
      <p className="text-sm text-gray-700" data-testid="push-guest-gate">
        {tr('這是試玩模式，推播要送到真的帳號。按右上角免費註冊、登入後回到這裡，就能在手機上開啟。', 'This is the guest preview, and push needs a real account. Sign up free from the top right, log in, then come back here to turn it on for your phone.')}
      </p>
    );
  } else if (env === 'in-app-browser') {
    body = (
      <div className="space-y-3" data-testid="push-in-app-browser">
        <p className="text-sm text-gray-700">{tr('你現在在 LINE（或其他 App）的內建瀏覽器裡，這裡無法開啟推播。', 'You\'re in LINE\'s (or another app\'s) built-in browser, which can\'t turn on push.')}</p>
        <Steps items={isIos()
          ? [tr('點右下角「⋯」或分享按鈕，選「用 Safari 開啟」', 'Tap "⋯" or the share button and choose "Open in Safari"'), tr('在 Safari 回到 設定 → 手機推播，照著步驟開啟', 'In Safari, come back to Settings → Push notifications and follow the steps')]
          : [tr('點右上角「⋯」，選「用預設瀏覽器開啟」', 'Tap "⋯" and choose "Open in default browser"'), tr('在瀏覽器回到 設定 → 手機推播，按「開啟推播」', 'In the browser, come back to Settings → Push notifications and tap "Turn on push"')]} />
        <button type="button" onClick={copyLink} className="text-xs text-petal-rose-deep hover:underline">
          {copied ? tr('已複製網址', 'Link copied') : tr('或複製網址，貼到瀏覽器開啟', 'Or copy the link and paste it into your browser')}
        </button>
      </div>
    );
  } else if (env === 'ios-needs-install') {
    body = (
      <div className="space-y-3" data-testid="push-ios-install">
        <p className="text-sm text-gray-700">{tr('iPhone 只會把通知送給「加入主畫面」的 Twogether，四個步驟就好：', 'iPhone only sends notifications to Twogether once it\'s on your Home Screen. Four steps:')}</p>
        <Steps items={[
          tr('點 Safari 下方的分享按鈕（方框加向上箭頭）', 'Tap Safari\'s share button (the square with an up arrow)'),
          tr('往下滑，選「加入主畫面」', 'Scroll down and choose "Add to Home Screen"'),
          tr('從主畫面的 Twogether 圖示打開，並重新登入一次', 'Open Twogether from the Home Screen icon and log in once more'),
          tr('回到 設定 → 手機推播，按「開啟推播」', 'Go to Settings → Push notifications and tap "Turn on push"'),
        ]} />
        <p className="text-xs text-gray-500">{tr('主畫面的 App 和 Safari 不共用登入狀態，所以需要再登入一次。', 'The Home Screen app doesn\'t share Safari\'s login, so you\'ll sign in once more.')}</p>
      </div>
    );
  } else if (env === 'ios-too-old') {
    body = (
      <p className="text-sm text-gray-700" data-testid="push-ios-too-old">
        {tr('手機推播需要 iOS 16.4 以上。到「設定 → 一般 → 軟體更新」更新後就能開啟；在那之前可以先用上面的 LINE 通知。', 'Push needs iOS 16.4 or later. Update in Settings → General → Software Update to turn it on; until then, use LINE notifications above.')}
      </p>
    );
  } else if (env === 'unsupported') {
    body = (
      <p className="text-sm text-gray-700" data-testid="push-unsupported">
        {tr('這個瀏覽器不支援推播通知。改用 Chrome、Safari、Edge 或 Firefox 開啟 Twogether，或先使用上面的 LINE 通知。', 'This browser doesn\'t support push. Open Twogether in Chrome, Safari, Edge or Firefox, or use LINE notifications above for now.')}
      </p>
    );
  } else if (thisDeviceOn) {
    body = (
      <div className="flex flex-wrap items-center gap-3" data-testid="push-on">
        <span className="inline-flex items-center gap-2 text-sm text-gray-800">
          <span className="w-2 h-2 rounded-full bg-green-500" /> {tr('這台裝置已開啟推播', 'Push is on for this device')}
        </span>
        <button type="button" onClick={sendTest} disabled={busy} data-testid="push-test"
          className="px-3 py-1.5 rounded-full border border-petal-rule text-sm text-petal-ink hover:bg-petal-cream-2 disabled:opacity-50">
          {tr('傳一則測試通知', 'Send a test notification')}
        </button>
      </div>
    );
  } else if (permission === 'denied') {
    body = (
      <div className="space-y-3" data-testid="push-denied">
        <p className="text-sm text-gray-700">{tr('這台裝置先前拒絕了通知權限，需要到系統設定重新允許：', 'This device blocked notifications earlier. Allow them again in settings:')}</p>
        <Steps items={isIos()
          ? [tr('打開 iPhone 的「設定 → 通知」', 'Open iPhone Settings → Notifications'), tr('找到 Twogether，打開「允許通知」', 'Find Twogether and turn on "Allow Notifications"'), tr('回到這裡按「開啟推播」', 'Come back here and tap "Turn on push"')]
          : [tr('點網址列左邊的圖示，打開「通知」權限', 'Tap the icon left of the address bar and allow Notifications'), tr('重新整理頁面後按「開啟推播」', 'Refresh the page and tap "Turn on push"')]} />
        <button type="button" onClick={enable} disabled={busy} data-testid="push-enable"
          className="px-4 py-2 rounded-full bg-petal-rose-deep text-white text-sm font-medium shadow-sm hover:opacity-90 active:scale-[0.98] transition disabled:opacity-50">
          {tr('開啟推播', 'Turn on push')}
        </button>
      </div>
    );
  } else {
    body = (
      <button type="button" onClick={enable} disabled={busy} data-testid="push-enable"
        className="px-4 py-2 rounded-full bg-petal-rose-deep text-white text-sm font-medium shadow-sm hover:opacity-90 active:scale-[0.98] transition disabled:opacity-50">
        {busy ? tr('開啟中…', 'Turning on…') : tr('開啟推播', 'Turn on push')}
      </button>
    );
  }

  const listed = guest ? [] : (thisDeviceOn ? devices : otherDevices);

  return (
    <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6" data-testid="settings-push">
      <h3 className="text-lg font-bold text-gray-800 mb-1">{tr('手機推播', 'Push notifications')}</h3>
      <p className="text-xs text-gray-500 mb-4">
        {tr('另一半回覆、傳來邀請或提醒你時，直接跳出手機通知，不用打開 App 也不用 LINE。每台裝置分開開關；也綁定了 LINE 的話兩邊都會收到，可以在上方關掉 LINE 通知。', 'When your partner replies, sends an invitation or a reminder, it pops up on your phone, no app or LINE needed. Each device is switched on separately; if LINE is linked too you\'ll get both, and you can turn LINE off above.')}
      </p>
      {body}
      {listed.length > 0 && (
        <div className="mt-4 border-t border-petal-rule pt-3" data-testid="push-devices">
          <p className="text-xs text-gray-500 mb-2">{tr('會收到推播的裝置', 'Devices that get push')}</p>
          <ul className="space-y-1.5">
            {listed.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-3 text-sm text-gray-700">
                <span>
                  {platformLabel(d.platform)}
                  {d.endpoint === myEndpoint ? tr('（這台）', ' (this one)') : ''}
                </span>
                <button type="button" onClick={() => removeDevice(d)} className="text-xs text-gray-500 hover:text-red-600">
                  {tr('關閉', 'Turn off')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
