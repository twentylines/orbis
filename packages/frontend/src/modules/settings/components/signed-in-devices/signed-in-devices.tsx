import {
  type LockedDevice,
  type SignedInDays,
  type SignedInDevice,
  type SignedInDevices,
  signedInDays,
  signedInDevicesSchema,
} from '@runtipi/common/schemas/signed-in';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconDeviceDesktop, IconDeviceMobile } from '@tabler/icons-react';
import { useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { checked } from '@/lib/checked';
import { refusal, requestJson } from '@/lib/dashboard-json';
import { fromNow } from '@/modules/ask/views/view-data';
import { deviceName, isHandheld } from '../../helpers/device-name';
import { SettingCard, SettingRow } from '../setting-rows/setting-rows';

const url = '/api/auth/devices';
const devicesKey = (user: number) => ['signed-in-devices', user];
const ask = async (path: string, request: { method?: string; body?: unknown; signal?: AbortSignal } = {}) =>
  checked(signedInDevicesSchema, await requestJson(path, { ...request, timeout: 20_000, refused: refusal }), 'Your devices could not be read.');

function useSignedInDevices() {
  const { user } = useAppContext();
  const enabled = useWindowVisible();
  return useQuery({
    queryKey: devicesKey(user.id),
    queryFn: ({ signal }) => ask(url, { signal }),
    enabled,
    staleTime: 15_000,
    refetchInterval: 15_000,
  });
}
/** Every change answers with how it is now. */
function useDeviceChange<Values>(request: (values: Values) => Promise<SignedInDevices>) {
  const { user } = useAppContext();
  const client = useQueryClient();
  return useMutation({
    meta: { invalidates: false },
    mutationFn: request,
    onSuccess: (now) => client.setQueryData(devicesKey(user.id), now),
    onError: () => client.invalidateQueries({ queryKey: devicesKey(user.id) }),
  });
}

const lengths: Record<SignedInDays, string> = { 1: '1 day', 7: '1 week', 30: '30 days' };
export function StaySignedInRow() {
  const { data } = useSignedInDevices();
  const change = useDeviceChange((days: SignedInDays) => ask(url, { method: 'PUT', body: { days } }));
  const days = (change.isPending ? change.variables : undefined) ?? data?.days;
  return (
    <SettingRow
      id="setting-stay-signed-in"
      label="Stay signed in"
      labelId="setting-stay-signed-in-label"
      detail="From the next sign-in"
      problem={
        change.error ? (
          <p className="setting-row-problem" role="alert">
            {change.error.message}
          </p>
        ) : null
      }
    >
      <Select
        value={days ? String(days) : ''}
        disabled={!data || change.isPending}
        onValueChange={(value) => change.mutate(Number(value) as SignedInDays)}
      >
        <SelectTrigger className="security-days" aria-labelledby="setting-stay-signed-in-label">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {signedInDays.map((value) => (
            <SelectItem key={value} value={String(value)}>
              {lengths[value]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  );
}

const place = ({ address, mac }: { address: string | null; mac: string | null }) => [address, mac?.toUpperCase()].filter(Boolean).join(', ');
const about = ({ here, usedAt, signedInAt, ...device }: SignedInDevice, now: number) => {
  const seen = usedAt ?? signedInAt;
  return [here ? 'This device' : seen ? (now - seen < 60_000 ? 'Now' : fromNow(seen, now)) : null, place(device)].filter(Boolean).join(', ');
};

const attempts = ({ tries, lockedAt }: LockedDevice, now: number) =>
  `${tries} wrong tries, ${now - lockedAt < 60_000 ? 'Now' : fromNow(lockedAt, now)}`;

/** Too many wrong passwords lock a device out. Somebody who is signed in can let it try again. */
export function LockedDevicesCard() {
  const { data, dataUpdatedAt } = useSignedInDevices();
  const unlock = useDeviceChange((id: string) => ask(`${url}/locked/${id}`, { method: 'DELETE' }));
  if (!data?.locked.length) return null;
  return (
    <SettingCard id="setting-locked-devices" title="Locked devices" tab="Devices">
      {data.locked.map((device) => {
        const Icon = isHandheld(device.agent) ? IconDeviceMobile : IconDeviceDesktop;
        const name = deviceName(device.agent);
        return (
          <SettingRow
            key={device.id}
            className="security-locked"
            icon={<Icon size={22} aria-hidden="true" />}
            label={name}
            detail={
              <>
                <span>{place(device)}</span>
                <span>{attempts(device, dataUpdatedAt)}</span>
              </>
            }
          >
            <Button
              type="button"
              variant="outline"
              aria-label={`Unlock ${name}`}
              loading={unlock.isPending && unlock.variables === device.id}
              disabled={unlock.isPending}
              onClick={() => unlock.mutate(device.id)}
            >
              Unlock
            </Button>
          </SettingRow>
        );
      })}
      {unlock.error ? <InlineFeedback>{unlock.error.message}</InlineFeedback> : null}
    </SettingCard>
  );
}

export function SignedInDevicesCard() {
  const { data, error, dataUpdatedAt } = useSignedInDevices();
  const change = useDeviceChange((id: string | null) => ask(id ? `${url}/${id}` : url, { method: 'DELETE' }));
  const [whole, setWhole] = useState(false);
  const devices = data?.devices ?? [];
  const shown = whole ? devices : devices.slice(0, 5);
  const others = devices.filter(({ here }) => !here).length;
  const waiting = change.isPending ? change.variables : undefined;
  return (
    <SettingCard
      id="setting-devices"
      title="Signed-in devices"
      tab="Devices"
      action={
        others > 1 ? (
          <Button type="button" variant="outline" loading={waiting === null} disabled={change.isPending} onClick={() => change.mutate(null)}>
            Sign out others
          </Button>
        ) : null
      }
    >
      {shown.map((device) => {
        const Icon = isHandheld(device.agent) ? IconDeviceMobile : IconDeviceDesktop;
        const name = deviceName(device.agent);
        return (
          <SettingRow key={device.id} icon={<Icon size={22} aria-hidden="true" />} label={name} detail={about(device, dataUpdatedAt)}>
            {device.here ? null : (
              <Button
                type="button"
                variant="outline"
                aria-label={`Sign out ${name}`}
                loading={waiting === device.id}
                disabled={change.isPending}
                onClick={() => change.mutate(device.id)}
              >
                Sign out
              </Button>
            )}
          </SettingRow>
        );
      })}
      {devices.length > shown.length ? (
        <Button type="button" variant="outline" onClick={() => setWhole(true)}>
          Show all {devices.length}
        </Button>
      ) : null}
      {(change.error ?? error) ? <InlineFeedback>{(change.error ?? error)?.message}</InlineFeedback> : null}
    </SettingCard>
  );
}
