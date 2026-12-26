import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { httpsSettingsPath, httpsSetupVisible } from '@/desktop/secure-access';
import { nearbyAdvertisingMessage, nearbyUnavailableMessage } from './nearby-visibility-reason';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { AutosavedSettingSwitch } from '@/modules/settings/components/autosaved-setting-switch';
import {
  type NearbyVisibilityState,
  nearbyVisibilityKey,
  readNearbyVisibility,
  setNearbyVisibility,
  useNearbyVisibilityToggle,
} from './nearby-visibility-toggle';
import './nearby-visibility.css';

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
  return (
    <div className="nearby-visibility">
      <AutosavedSettingSwitch label="Allow nearby discovery" toggle={{ ...toggle, disabled: toggle.disabled || toggle.pending }} showStatus />
      <p>Orbis servers on your network can then find the address of this one. They still need your approval to do anything here.</p>
      <output aria-live="polite">
        {toggle.pending || toggle.error
          ? ''
          : state?.available
            ? nearbyAdvertisingMessage(state)
            : state
              ? nearbyUnavailableMessage(state.reasonCode)
              : status.isFetching
                ? 'Checking nearby discovery…'
                : 'Nearby discovery status has not been confirmed.'}
      </output>
      <div className="nearby-visibility-actions">
        <Button
          type="button"
          variant="outline"
          disabled={!allowed || toggle.pending || status.isFetching}
          onClick={() => {
            void status.refetch();
          }}
        >
          Refresh
        </Button>
        {typeof window !== 'undefined' && httpsSetupVisible(window.location.protocol) ? (
          <Button asChild variant="ghost">
            <Link to={httpsSettingsPath}>Set up HTTPS</Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
