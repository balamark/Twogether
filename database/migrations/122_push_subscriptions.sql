-- Web Push (手機推播) subscriptions: one row per browser/device a user turned
-- push on for. iOS 16.4+ delivers these only to a Home Screen web app; Android
-- Chrome and desktop browsers work from a normal tab. services/webPushService
-- sends to every row of a user and deletes a row when the push service answers
-- 404/410 (the device unsubscribed, the app was removed, or the key expired).
--
-- endpoint is the push service URL (web.push.apple.com, fcm.googleapis.com…);
-- p256dh/auth are the browser's public keys used to encrypt each payload, so
-- the push service never sees the notification text.

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    -- 'ios' | 'android' | 'desktop' | 'other' — for the settings list and logs.
    platform TEXT NOT NULL DEFAULT 'other',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_success_at TIMESTAMPTZ,
    failure_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE push_subscriptions IS
  'Web Push subscriptions (one per device) that mirror in-app notifications to the user''s phone or browser.';
