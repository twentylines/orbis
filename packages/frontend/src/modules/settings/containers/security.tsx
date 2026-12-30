import './security.css';
import { Link } from 'react-router';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { PasswordRow } from '../components/change-password-form/change-password-form';
import { UsernameRow } from '../components/change-username-form/change-username-form';
import { TwoFactorRow } from '../components/otp-form/otp-form';
import { PasskeySettings } from '../components/passkey-settings/passkey-settings';
import { PasswordQuestions } from '../components/password-questions/password-questions';
import { LockdownCard, LockdownSettings } from '../components/lockdown/lockdown';
import { RemoteAccess } from '../components/remote-access/remote-access';
import { SettingCard, SettingToggleRow } from '../components/setting-rows/setting-rows';
import { LockedDevicesCard, SignedInDevicesCard, StaySignedInRow } from '../components/signed-in-devices/signed-in-devices';
import { useGeneralSettingToggle } from '../hooks/use-general-setting-toggles';

function Visitors() {
  const guests = useGeneralSettingToggle('guest-dashboard', true);
  return (
    <SettingCard title="Visitors" tab="Advanced">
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

export function SecurityContainer({ totpEnabled, username }: { totpEnabled: boolean; username?: string }) {
  const { user } = useAppContext();
  return (
    <div className="setting-cards">
      {user.operator ? <LockdownCard /> : null}
      <SettingCard title="Sign-in" tab="Users">
        <UsernameRow username={username} />
        <PasswordRow />
        <TwoFactorRow totpEnabled={totpEnabled} />
        <StaySignedInRow />
      </SettingCard>
      <PasskeySettings totpEnabled={totpEnabled} />
      <LockedDevicesCard />
      <SignedInDevicesCard />
      {user.operator ? <LockdownSettings /> : null}
      {user.operator ? <PasswordQuestions /> : null}
      {user.operator ? <Visitors /> : null}
      {user.operator ? <RemoteAccess /> : null}
    </div>
  );
}
