import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { httpsSettingsPath } from '@/desktop/secure-access';
import { nearbyUnavailableMessage } from './nearby-visibility-reason';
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
  const problem = toggle.pending ? '' : toggle.error || (!state || state.available ? '' : nearbyUnavailableMessage(state.reasonCode));
  const needsHttps = state?.available === false && state.reasonCode === 'https-required';
  return (
    <section className="cluster-settings-section nearby-visibility" data-row aria-labelledby="cluster-nearby-heading">
      <div className="cluster-settings-heading">
        <div>
          <h2 id="cluster-nearby-heading">Nearby servers</h2>
          <p>Other Orbis servers on this network can find this one.</p>
          {problem ? (
            <output aria-live="polite">
              {problem} {needsHttps ? <Link to={httpsSettingsPath}>Turn on HTTPS</Link> : null}
              {toggle.retry ? (
                <button type="button" className="nearby-visibility-retry" onClick={toggle.retry}>
                  Try again
                </button>
              ) : null}
            </output>
          ) : null}
        </div>
        <AutosavedSettingSwitch
          label={<span className="visually-hidden">Allow nearby discovery</span>}
          toggle={{ ...toggle, error: null, disabled: toggle.disabled || toggle.pending }}
        />
      </div>
    </section>
  );
}
