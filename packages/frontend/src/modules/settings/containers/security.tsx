import './security.css';
import { Link } from 'react-router';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { PasswordRow } from '../components/change-password-form/change-password-form';
import { UsernameRow } from '../components/change-username-form/change-username-form';
import { TwoFactorRow } from '../components/otp-form/otp-form';
import { PasskeySettings } from '../components/passkey-settings/passkey-settings';
import { PasswordQuestions } from '../components/password-questions/password-questions';
import { SettingCard, SettingToggleRow } from '../components/setting-rows/setting-rows';
import { SignedInDevicesCard, StaySignedInRow } from '../components/signed-in-devices/signed-in-devices';
import { useGeneralSettingToggle } from '../hooks/use-general-setting-toggles';
import { useSsh, useSshToggle } from '../hooks/use-ssh';

function Visitors() {
  const guests = useGeneralSettingToggle('guest-dashboard', true);
  return (
    <SettingCard title="Visitors">
      <SettingToggleRow id="setting-guestDashboard" toggle={guests} label="Guest dashboard" detail="Shows chosen apps without signing in">
        {guests.checked ? (
          <Button asChild variant="outline">
            <Link to="/apps">Choose apps</Link>
          </Button>
        ) : null}
      </SettingToggleRow>
    </SettingCard>
  );
}

function RemoteAccess() {
  const { data: ssh } = useSsh();
  const toggle = useSshToggle();
  if (!ssh?.available) return null;
  const { user, address } = ssh;
  return (
    <SettingCard title="Remote access">
      <SettingToggleRow
        id="setting-ssh"
        toggle={toggle}
        label="SSH"
        detail={toggle.checked && user && address ? `ssh ${user}@${address}` : 'Linux terminal from another computer at home'}
      />
    </SettingCard>
  );
}

export function SecurityContainer({ totpEnabled, username }: { totpEnabled: boolean; username?: string }) {
  const { user } = useAppContext();
  return (
    <div className="setting-cards">
      <SettingCard title="Sign-in">
        <UsernameRow username={username} />
        <PasswordRow />
        <TwoFactorRow totpEnabled={totpEnabled} />
        <StaySignedInRow />
      </SettingCard>
      <PasskeySettings totpEnabled={totpEnabled} />
      <SignedInDevicesCard />
      {user.operator ? <PasswordQuestions /> : null}
      {user.operator ? <Visitors /> : null}
      {user.operator ? <RemoteAccess /> : null}
    </div>
  );
}
