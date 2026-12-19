import { useCallback } from 'react';
import { apiService } from '../services/api';
import { useCachedQuery, userKey } from '../services/queryCache';
import type { DesireGaugeState, MyGauge } from '../utils/desireGauge';

// 想要指數 state shared by the calendar and Settings: one cache key, so a change
// saved in Settings shows on the calendar right away (and vice versa).
// Guests never load it (the feature is an admin-gated trial).
export function useDesireGauge(enabled: boolean) {
  const query = useCachedQuery<DesireGaugeState>(
    enabled ? userKey('/desire-gauge') : null,
    () => apiService.getDesireGauge(),
    { staleMs: 30_000 },
  );

  const { mutate } = query;
  const patchMe = useCallback((patch: Partial<MyGauge>) => {
    mutate((prev) => {
      if (!prev?.me) return prev ?? { available: false };
      return { ...prev, me: { ...prev.me, ...patch } };
    });
  }, [mutate]);

  return { ...query, patchMe };
}
