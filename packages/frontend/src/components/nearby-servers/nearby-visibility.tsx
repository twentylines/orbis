import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { httpsSettingsPath } from '@/desktop/secure-access';
import { nearbyUnavailableMessage } from './nearby-visibility-reason';
import { useAppContext } from '@/context/app-context';
import { SettingToggleRow } from '@/modules/settings/components/setting-rows/setting-rows';
import {
  type NearbyVisibilityState,
  nearbyVisibilityKey,
  readNearbyVisibility,
  setNearbyVisibility,
  useNearbyVisibilityToggle,
} from './nearby-visibility-toggle';

export { readNearbyVisibility, setNearbyVisibility };

export function NearbyVisibility({ disabled = false }: { disabled?: boolean }) {
  const { toggle, status, allowed } = useNearbyVisibilityToggle(true, disabled);
  const state = status.data;
  const client = useQueryClient();
  const { user } = useAppContext();
  useEffect(() => {
    if (!allowed || !state?.available || !state.sharing) return;
    const expiry = Date.parse(state.sharing.expiresAt);
    const timer = setTimeout(
      () =>
        client.setQueryData<NearbyVisibilityState>(nearbyVisibilityKey(user.id), (current) =>
          current === state ? { ...state, sharing: null } : current,
        ),
      Math.max(0, expiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [allowed, client, state, user.id]);
  const reason = !toggle.pending && state?.available === false ? nearbyUnavailableMessage(state.reasonCode) : '';
  return (
    <SettingToggleRow
      id="cluster-nearby"
      label="Nearby servers"
      detail={
        reason ? (
          <output aria-live="polite">
            {reason} {state?.available === false && state.reasonCode === 'https-required' ? <Link to={httpsSettingsPath}>Turn on HTTPS</Link> : null}
          </output>
        ) : (
          'Other Orbis servers on this network can find this one'
        )
      }
      toggle={{ ...toggle, disabled: toggle.disabled || toggle.pending }}
    />
  );
}
