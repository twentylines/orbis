import { type Lockdown, type LockdownChoice, lockdownSchema } from '@runtipi/common/schemas/signed-in';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconLock } from '@tabler/icons-react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useWindowVisible } from '@/desktop/window-visibility';
import { checked } from '@/lib/checked';
import { refusal, requestJson } from '@/lib/dashboard-json';
import { fromNow } from '@/modules/ask/views/view-data';
import { SettingCard, SettingRow, SettingSwitchRow } from '../setting-rows/setting-rows';

const key = ['sign-in-lockdown'] as const;
const ask = async (request: { method?: string; body?: unknown; signal?: AbortSignal } = {}) =>
  checked(lockdownSchema, await requestJson('/api/auth/lockdown', { ...request, timeout: 20_000, refused: refusal }), 'Lockdown could not be read.');

const useLockdown = () =>
  useQuery({ queryKey: key, queryFn: ({ signal }) => ask({ signal }), enabled: useWindowVisible(), staleTime: 15_000, refetchInterval: 15_000 });
function useLockdownChange<Values>(request: (values: Values) => Promise<Lockdown>) {
  const client = useQueryClient();
  return useMutation({
    meta: { invalidates: false },
    mutationFn: async (values: Values) => {
      await client.cancelQueries({ queryKey: key, exact: true });
      return request(values);
    },
    onSuccess: (now) => client.setQueryData(key, now),
    onError: () => client.invalidateQueries({ queryKey: key }),
  });
}

/** Only while nobody can sign in. */
export function LockdownCard() {
  const { data, dataUpdatedAt } = useLockdown();
  const end = useLockdownChange<void>(() => ask({ method: 'DELETE' }));
  if (!data?.since) return null;
  return (
    <SettingCard id="setting-lockdown-now" title="Lockdown" tab="Users">
      <SettingRow
        className="security-locked"
        icon={<IconLock size={22} aria-hidden="true" />}
        label="Nobody can sign in"
        detail={dataUpdatedAt - data.since < 60_000 ? 'Now' : `Began ${fromNow(data.since, dataUpdatedAt)}`}
      >
        <Button type="button" variant="outline" aria-label="End lockdown" loading={end.isPending} onClick={() => end.mutate()}>
          End
        </Button>
      </SettingRow>
      {end.error ? <InlineFeedback>{end.error.message}</InlineFeedback> : null}
    </SettingCard>
  );
}

const counts = [1, 2, 3, 4, 5, 10];
export function LockdownSettings() {
  const { data } = useLockdown();
  const change = useLockdownChange((body: LockdownChoice) => ask({ method: 'PUT', body }));
  if (!data) return null;
  const { enabled, devices, keepSignedIn } = change.isPending ? change.variables : data;
  const set = (part: Partial<LockdownChoice>) => change.mutate({ enabled, devices, keepSignedIn, ...part });
  return (
    <SettingCard id="setting-lockdown" title="Lockdown mode" tab="Protection">
      <SettingSwitchRow
        label="Lock down after failed sign-ins"
        detail="Nobody can sign in until you end it"
        checked={enabled}
        disabled={change.isPending}
        onCheckedChange={(on) => set({ enabled: on })}
      />
      {enabled ? (
        <>
          <SettingRow label="Starts after" labelId="setting-lockdown-devices">
            <Select value={String(devices)} disabled={change.isPending} onValueChange={(value) => set({ devices: Number(value) })}>
              <SelectTrigger className="security-locked-count" aria-labelledby="setting-lockdown-devices">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[...new Set([...counts, devices])]
                  .sort((a, b) => a - b)
                  .map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {count === 1 ? '1 locked device' : `${count} locked devices`}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingSwitchRow
            label="Keep signed-in devices"
            detail={keepSignedIn ? 'They can end the lockdown' : 'Everyone is signed out. Only orbis unlock on the server ends it'}
            checked={keepSignedIn}
            disabled={change.isPending}
            onCheckedChange={(on) => set({ keepSignedIn: on })}
          />
        </>
      ) : null}
      {change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
    </SettingCard>
  );
}
