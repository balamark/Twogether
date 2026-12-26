import { useEffect, useState } from 'react';
import { tr } from '../i18n/tr';
import { apiService } from '../services/api';
import type { Notification } from '../App';
import { useDesireGauge } from '../hooks/useDesireGauge';
import {
  DEFAULT_GAUGE_CADENCE,
  GAUGE_CADENCE_MAX,
  GAUGE_CADENCE_MIN,
  GAUGE_COLORS,
  GAUGE_MESSAGE_MAX,
  GAUGE_NAME_MAX,
  GAUGE_NAME_PRESETS,
  GAUGE_PALETTES,
  defaultGaugeMessage,
  gaugeMessagePresets,
  gaugeNameOf,
  paletteOf,
  type MyGauge,
} from '../utils/desireGauge';

// 設定 → 親密與身體 → 想要指數. Only rendered for couples an admin switched the
// trial on for. Every control saves on its own, optimistically (playbook §R7):
// the screen changes first, and a failed save rolls back with the reason.

type SettingsPatch = Partial<Pick<MyGauge, 'enabled' | 'cadence_days' | 'display_name' | 'color' | 'notify_message'>>;

interface Props {
  enabled: boolean;
  myNickname: string;
  partnerNickname: string;
  partnerConnected: boolean;
  showNotification: (n: Omit<Notification, 'id'>) => void;
}

export default function DesireGaugeSettings({ enabled: canLoad, myNickname, partnerNickname, partnerConnected, showNotification }: Props) {
  const { data, patchMe } = useDesireGauge(canLoad);
  const me = data?.available ? data.me : undefined;

  const [nameDraft, setNameDraft] = useState('');
  const [cadenceDraft, setCadenceDraft] = useState(String(DEFAULT_GAUGE_CADENCE));
  const [messageMode, setMessageMode] = useState<'preset' | 'custom'>('preset');
  const [customMessage, setCustomMessage] = useState('');

  const serverName = me?.display_name ?? '';
  const serverCadence = me?.cadence_days ?? DEFAULT_GAUGE_CADENCE;
  const name = gaugeNameOf(me);
  const presets = gaugeMessagePresets(name);
  const serverMessage = me?.notify_message ?? null;

  useEffect(() => { setNameDraft(serverName); }, [serverName]);
  useEffect(() => { setCadenceDraft(String(serverCadence)); }, [serverCadence]);
  useEffect(() => {
    if (serverMessage && !presets.slice(1).includes(serverMessage)) {
      setMessageMode('custom');
      setCustomMessage(serverMessage);
    }
    // presets only change with the name; re-check when the saved message changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverMessage]);

  if (!me) return null;

  const save = async (patch: SettingsPatch, successMessage?: string) => {
    const before: SettingsPatch = {};
    for (const k of Object.keys(patch) as (keyof SettingsPatch)[]) {
      (before as Record<string, unknown>)[k] = me[k];
    }
    patchMe(patch);
    try {
      const saved = await apiService.updateDesireGauge(patch);
      if (saved) patchMe(saved);
      if (successMessage) showNotification({ type: 'success', title: tr('已儲存', 'Saved'), message: successMessage, duration: 2500 });
    } catch (e) {
      patchMe(before);
      showNotification({
        type: 'error',
        title: tr('想要指數沒有存成功', 'Desire gauge not saved'),
        message: (e as Error)?.message || tr('剛才的修改還沒生效，請稍後再試一次', 'The change hasn\'t taken effect yet. Try again in a moment'),
        duration: 5000,
      });
    }
  };

  const saveName = (value: string) => {
    const next = value.trim();
    if (next === (serverName || '').trim()) return;
    void save({ display_name: next || null });
  };

  const saveCadence = (n: number) => {
    const clamped = Math.min(GAUGE_CADENCE_MAX, Math.max(GAUGE_CADENCE_MIN, Math.round(n)));
    setCadenceDraft(String(clamped));
    if (clamped !== serverCadence) void save({ cadence_days: clamped });
  };

  const selectedPreset = messageMode === 'custom'
    ? -1
    : serverMessage === null ? 0 : presets.indexOf(serverMessage);

  const palette = paletteOf(me.color);
  const previewMessage = (serverMessage || '').trim() || defaultGaugeMessage(name);
  const fieldsDisabled = !me.enabled;

  return (
    <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6" data-testid="settings-desire-gauge">
      <h3 className="text-lg font-bold text-gray-800 mb-1 flex items-center gap-2">
        <span>💧 {tr('想要指數', 'Desire gauge')}</span>
        <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-sky-100 text-sky-800 tracking-wide">{tr('試用', 'TRIAL')}</span>
      </h3>
      <p className="text-xs text-gray-500 mb-4 leading-relaxed">
        {tr('設定你大約幾天想要一次，日曆會像水位一樣慢慢漲到 100%，TA 一眼就看得懂。記一筆親密紀錄會自動歸零；滿 100% 時會通知 TA。', 'Set roughly how often you want it. The calendar fills up to 100% like a water level, so your partner can read it at a glance. Logging an intimate record resets it, and your partner is notified at 100%.')}
      </p>

      <label className="flex items-start justify-between gap-4 cursor-pointer">
        <div className="flex-1">
          <div className="text-sm font-medium text-gray-700">{tr('啟用我的想要指數', 'Turn on my desire gauge')}</div>
          <p className="text-xs text-gray-500 mt-1">
            {partnerConnected
              ? tr(`開啟後，${partnerNickname || '另一半'}會在日曆上看到你的指數。`, `Once on, ${partnerNickname || 'your partner'} sees your gauge on the calendar.`)
              : tr('配對後，另一半就能在日曆上看到你的指數。', 'Once you pair, your partner sees your gauge on the calendar.')}
          </p>
        </div>
        <input
          type="checkbox"
          data-testid="desire-gauge-toggle"
          checked={me.enabled}
          onChange={(e) => void save({ enabled: e.target.checked }, e.target.checked
            ? (me.started_on
              ? tr('想要指數已重新開啟，先前的歷史水位已恢復顯示', 'Desire gauge on; your previous history is visible again')
              : tr('想要指數已開啟，從今天開始累積', 'Desire gauge on; it starts filling from today'))
            : tr('想要指數已隱藏，歷史資料仍會保留，隨時可再次開啟', 'Desire gauge hidden; your history is kept and returns whenever you turn it back on'))}
          className="w-5 h-5 mt-1 accent-sky-600"
        />
      </label>

      <fieldset disabled={fieldsDisabled} className={`mt-5 space-y-5 ${fieldsDisabled ? 'opacity-50' : ''}`} data-testid="desire-gauge-fields">
        {/* Name */}
        <div>
          <div className="text-sm font-medium text-gray-700 mb-2">{tr('顯示名稱', 'Name')}</div>
          <div className="flex flex-wrap gap-2 mb-2">
            {GAUGE_NAME_PRESETS.map((preset) => {
              const selected = name === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => { setNameDraft(preset); saveName(preset); }}
                  className={`px-3 py-1.5 rounded-full border text-xs ${selected ? 'border-sky-600 bg-sky-50 text-sky-800' : 'border-gray-300 text-gray-600 hover:border-gray-500'}`}
                  aria-pressed={selected}
                >
                  {preset}
                </button>
              );
            })}
          </div>
          <input
            type="text"
            value={nameDraft}
            maxLength={GAUGE_NAME_MAX}
            placeholder={tr('或自己取名（最多 12 字）', 'Or name it yourself (up to 12 characters)')}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={(e) => saveName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            data-testid="desire-gauge-name"
            className="w-full p-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-sky-500"
          />
          <p className="text-xs text-gray-500 mt-1">{tr('你和 TA 看到的都是這個名字。', 'You and your partner both see this name.')}</p>
        </div>

        {/* Cadence */}
        <div>
          <div className="text-sm font-medium text-gray-700 mb-2">{tr('頻率', 'How often')}</div>
          <div className="flex items-center gap-2 text-sm text-gray-700">
            <span>{tr('大約每', 'About every')}</span>
            <button type="button" aria-label={tr('少一天', 'One day less')} onClick={() => saveCadence(serverCadence - 1)} className="w-8 h-8 rounded-full border border-gray-300">−</button>
            <input
              type="number"
              inputMode="numeric"
              min={GAUGE_CADENCE_MIN}
              max={GAUGE_CADENCE_MAX}
              value={cadenceDraft}
              onChange={(e) => setCadenceDraft(e.target.value)}
              onBlur={(e) => saveCadence(Number(e.target.value) || serverCadence)}
              data-testid="desire-gauge-cadence"
              className="w-16 p-2 border border-gray-300 rounded-lg text-center"
            />
            <button type="button" aria-label={tr('多一天', 'One day more')} onClick={() => saveCadence(serverCadence + 1)} className="w-8 h-8 rounded-full border border-gray-300">＋</button>
            <span>{tr('天想要一次', 'days')}</span>
          </div>
          <p className="text-xs text-gray-500 mt-1">
            {tr(`第 ${serverCadence} 天會滿 100%，每天大約漲 ${Math.round(100 / serverCadence)}%。調整頻率會保留過去的歷史頻率，並計入每月平均趨勢。`, `Reaches 100% on day ${serverCadence}, about ${Math.round(100 / serverCadence)}% a day. Past days keep their original cadence and feed the monthly trend.`)}
          </p>
        </div>

        {/* Color */}
        <div>
          <div className="text-sm font-medium text-gray-700 mb-2">{tr('顏色', 'Color')}</div>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
            {GAUGE_COLORS.map((key) => {
              const p = GAUGE_PALETTES[key];
              const selected = me.color === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => { if (!selected) void save({ color: key }); }}
                  data-testid={`desire-gauge-color-${key}`}
                  aria-pressed={selected}
                  className={`rounded-lg border p-2 text-xs text-gray-700 flex flex-col items-center gap-1 ${selected ? 'ring-2 ring-offset-1' : 'border-gray-200'}`}
                  style={selected ? { borderColor: p.full, ['--tw-ring-color' as string]: p.full } : undefined}
                >
                  <span className="w-8 h-8 rounded-sm border border-gray-200 relative overflow-hidden bg-gray-100" aria-hidden="true">
                    <span className="absolute inset-x-0 bottom-0" style={{ height: '67%', background: `linear-gradient(180deg, ${p.l3}, ${p.l4})` }} />
                  </span>
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Notification line */}
        <div>
          <div className="text-sm font-medium text-gray-700 mb-2">{tr('滿 100% 時傳給 TA 的訊息', 'Message your partner gets at 100%')}</div>
          <div className="space-y-2" role="radiogroup">
            {presets.map((preset, i) => (
              <label key={i} className="flex items-start gap-2 text-sm text-gray-700 cursor-pointer">
                <input
                  type="radio"
                  name="desire-gauge-message"
                  checked={selectedPreset === i}
                  onChange={() => { setMessageMode('preset'); void save({ notify_message: i === 0 ? null : preset }); }}
                  data-testid={`desire-gauge-message-${i}`}
                  className="mt-1 accent-sky-600"
                />
                <span>{preset}{i === 0 && <span className="text-xs text-gray-400">{tr('（預設，含蓄）', ' (default, discreet)')}</span>}</span>
              </label>
            ))}
            <label className="flex items-start gap-2 text-sm text-gray-700 cursor-pointer">
              <input
                type="radio"
                name="desire-gauge-message"
                checked={selectedPreset === -1}
                onChange={() => setMessageMode('custom')}
                data-testid="desire-gauge-message-custom"
                className="mt-1 accent-sky-600"
              />
              <span>{tr('自訂…', 'Write my own…')}</span>
            </label>
            {messageMode === 'custom' && (
              <textarea
                value={customMessage}
                maxLength={GAUGE_MESSAGE_MAX}
                rows={2}
                placeholder={tr('寫一句想讓 TA 收到的話（最多 80 字）', 'Write what you want your partner to get (up to 80 characters)')}
                onChange={(e) => setCustomMessage(e.target.value)}
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (v && v !== serverMessage) void save({ notify_message: v });
                }}
                data-testid="desire-gauge-message-text"
                className="w-full p-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-sky-500"
              />
            )}
          </div>
          <div className="mt-3 rounded-lg border p-3 text-xs" style={{ background: palette.soft, borderColor: palette.l2 }} data-testid="desire-gauge-preview">
            <div className="text-gray-500 mb-1">{tr('TA 的手機會收到：', 'Your partner\'s phone shows:')}</div>
            <div className="font-semibold text-gray-800">{tr(`💧 ${myNickname || '你'}的${name}滿了`, `💧 ${myNickname || 'Your'}'s ${name} is full`)}</div>
            <div className="text-gray-700">{previewMessage}</div>
          </div>
          <p className="text-xs text-gray-500 mt-2">
            {tr('通知會在 TA 那邊的早上 9 點到晚上 11 點之間送出，每次漲滿只通知一次。要手動歸零，請到日曆上方的想要指數卡片。', 'Notifications go out between 9 a.m. and 11 p.m. your partner\'s time, once per fill. To reset by hand, use the desire gauge card above the calendar.')}
          </p>
        </div>
      </fieldset>
    </div>
  );
}
