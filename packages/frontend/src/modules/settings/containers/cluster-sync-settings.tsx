import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ServerMark } from '@/components/server-mark/server-mark';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox/Checkbox';
import { Grow } from '@/components/ui/Grow/Grow';
import { Switch } from '@/components/ui/Switch/Switch';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useAutosavedToggle } from '../hooks/use-autosaved-toggle';
import {
  clusterSyncKey,
  readClusterSync,
  runClusterSync,
  saveClusterAutomatic,
  saveClusterSync,
  saveReceiving,
  syncCategoryKeys,
  syncCategoryNames,
  ClusterSyncError,
  type ClusterSyncHost,
  type ClusterSyncSnapshot,
  type SyncCategory,
} from './cluster-sync-api';
import { SheetCard, SheetRow } from '../components/setting-rows/sheet-rows';
import { useThemed } from '@/modules/themes/theme-box';
import './cluster-sync-settings.css';

const explanations: Record<SyncCategory, string> = {
  customisation: 'Colours, display and menu bar. Wallpapers, pins and windows stay as they are.',
  'orbis-updates': 'Whether Orbis updates itself. The time stays as it is.',
  'app-updates': 'Whether the same apps update themselves.',
  schedules: 'When the same apps update.',
};
const statusLabels = {
  idle: 'Changes waiting',
  synced: 'In sync',
  conflict: 'Changed there',
  partial: 'Partly in sync',
  unavailable: 'Did not answer',
  disabled: 'Off',
};
const resultLabels = {
  applied: '',
  unchanged: '',
  conflict: 'Changed on that server. Sync now replaces it.',
  refused: 'Not allowed on that server',
  failed: 'Not applied',
  unsupported: 'That server does not know these settings',
};
type Run = (work: (signal: AbortSignal) => Promise<unknown>, success: string) => Promise<void>;

function Categories({
  selected,
  onChange,
  disabled,
  accepted,
  id,
}: {
  selected: SyncCategory[];
  onChange: (next: SyncCategory[]) => void;
  disabled: boolean;
  accepted?: SyncCategory[];
  id: string;
}) {
  const themed = useThemed();
  return (
    <div className={themed ? 'sheet-list' : 'cluster-sync-categories'}>
      {syncCategoryKeys.map((category) => (
        <Checkbox
          key={category}
          id={`${id}-${category}`}
          className={themed ? 'sheet-check' : 'cluster-sync-check'}
          checked={selected.includes(category)}
          disabled={disabled || (accepted !== undefined && !accepted.includes(category))}
          onCheckedChange={(checked) => onChange(checked ? [...selected, category] : selected.filter((item) => item !== category))}
          label={
            <>
              <strong>{syncCategoryNames[category]}</strong>
              <small>{accepted !== undefined && !accepted.includes(category) ? 'Allow this on that server first.' : explanations[category]}</small>
            </>
          }
        />
      ))}
    </div>
  );
}
function Receiving({ value, busy, run }: { value: ClusterSyncSnapshot['receiving']; busy: boolean; run: Run }) {
  const id = useId();
  const [selected, setSelected] = useState(value.categories);
  return (
    <form
      className="cluster-sync-form"
      onSubmit={(event) => {
        event.preventDefault();
        void run((signal) => saveReceiving(value.revision, selected, signal), 'Receiving choices saved for this server and your local account.');
      }}
    >
      {value.configured && !value.usesYourAccount ? (
        <p part="notice" data-level="warning" className="cluster-sync-warning">
          Another account here chose this. Saving uses yours.
        </p>
      ) : null}
      <Categories id={id} selected={selected} onChange={setSelected} disabled={busy} />
      <div part="form.actions" className="cluster-sync-actions">
        <Button type="submit" intent="primary" disabled={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}
export function ClusterSyncHostChoices({ host, busy, run }: { host: ClusterSyncHost; busy: boolean; run: Run }) {
  const id = useId();
  const themed = useThemed();
  const { user } = useAppContext();
  const client = useQueryClient();
  const queryKey = clusterSyncKey(user.id);
  const visible = useWindowVisible();
  const reviewed = Boolean(host.plan?.usesYourAccount && host.plan.trustCurrent && host.plan.categories.length);
  const autoSync = useAutosavedToggle({
    id: `cluster-automatic:${host.id}`,
    scope: `cluster-sync-plan:${host.id}`,
    saved: host.plan?.automatic ?? false,
    disabled: !reviewed || busy || !visible,
    canSet: (checked) => !checked || host.available,
    save: async (checked, signal) => {
      const latest = client.getQueryData<ClusterSyncSnapshot>(queryKey)?.hosts.find((entry) => entry.id === host.id);
      if (!latest) throw new Error('The settings changed. Try again.');
      try {
        const saved = await saveClusterAutomatic(latest, checked, signal);
        await client.cancelQueries({ queryKey, exact: true });
        signal.throwIfAborted();
        client.setQueryData<ClusterSyncSnapshot>(
          queryKey,
          (current) =>
            current && {
              ...current,
              hosts: current.hosts.map((entry) =>
                entry.id === host.id && entry.plan?.revision === latest.plan?.revision && entry.plan
                  ? { ...entry, plan: { ...entry.plan, automatic: saved.automatic, revision: saved.revision } }
                  : entry,
              ),
            },
        );
      } catch (error) {
        if (!signal.aborted) void client.invalidateQueries({ queryKey });
        throw error;
      }
    },
  });
  const [enabled, setEnabled] = useState(Boolean(host.plan?.categories.length));
  const [selected, setSelected] = useState<SyncCategory[]>(host.plan?.categories ?? []);
  const [automaticDraft, setAutomaticDraft] = useState(host.plan?.automatic ?? false);
  const automatic = reviewed ? (host.plan?.automatic ?? false) : automaticDraft;
  const actual = enabled ? selected : [];
  const dirty =
    JSON.stringify([...actual].sort()) !== JSON.stringify([...(host.plan?.categories ?? [])].sort()) ||
    (enabled && automatic) !== (host.plan?.automatic ?? false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (autoSync.pending) return;
    void run(
      (signal) => saveClusterSync(host, actual, enabled && automatic, signal),
      actual.length ? 'Sync choices saved. Use Sync now, or keep selected settings in sync.' : 'Settings sync disabled for this server.',
    );
  };
  return (
    <article className={themed ? 'sheet-list' : 'cluster-sync-host'}>
      {themed ? (
        <SheetRow
          check
          label={`Sync to ${host.name}`}
          labelId={`${id}-name`}
          htmlFor={`${id}-enabled`}
          detail={
            host.available && !enabled && !host.plan?.categories.length
              ? undefined
              : host.available
                ? host.plan
                  ? statusLabels[host.plan.status]
                  : 'Not set up yet'
                : 'Offline'
          }
        >
          <Switch
            id={`${id}-enabled`}
            aria-labelledby={`${id}-name`}
            checked={enabled}
            disabled={busy || autoSync.pending}
            onCheckedChange={setEnabled}
          />
        </SheetRow>
      ) : (
        <div className="cluster-settings-line">
          <ServerMark id={host.id} />
          <div className="cluster-sync-name">
            <h3>{host.name}</h3>
            {host.available && !enabled && !host.plan?.categories.length ? null : (
              <span>{host.available ? (host.plan ? statusLabels[host.plan.status] : 'Not set up yet') : 'Offline'}</span>
            )}
          </div>
          <Switch
            id={`${id}-enabled`}
            checked={enabled}
            disabled={busy || autoSync.pending}
            onCheckedChange={setEnabled}
            label={<span className="visually-hidden">Sync to {host.name}</span>}
          />
        </div>
      )}
      {host.plan && !host.plan.trustCurrent ? (
        <p part="notice" data-level="warning" className="cluster-sync-warning">
          This server was paired again. Allow the settings there, then save here.
        </p>
      ) : null}
      {host.plan && !host.plan.usesYourAccount ? <p>Another admin account chose this. Saving uses yours.</p> : null}
      <form className={themed ? 'sheet-list' : 'cluster-sync-form'} onSubmit={submit}>
        <Grow open={enabled}>
          <div className={themed ? 'sheet-list' : 'cluster-sync-choices'}>
            <Categories id={id} selected={selected} onChange={setSelected} disabled={busy || autoSync.pending} accepted={host.accepted} />
            <Checkbox
              id={`${id}-automatic`}
              className={themed ? 'sheet-check' : 'cluster-sync-check'}
              checked={reviewed ? autoSync.checked : automaticDraft}
              disabled={reviewed ? autoSync.disabled || autoSync.pending : busy || !host.available}
              aria-busy={autoSync.pending || undefined}
              onCheckedChange={reviewed ? autoSync.setChecked : setAutomaticDraft}
              label={
                <>
                  <strong>Keep in sync</strong>
                  <small>What is changed on that server stays until you sync again.</small>
                </>
              }
            />
            {autoSync.pending || autoSync.saved ? <output>{autoSync.pending ? 'Saving…' : 'Saved'}</output> : null}
            {autoSync.error ? (
              <p part="notice" data-level="warning" className="cluster-sync-warning" role="alert">
                {autoSync.error}{' '}
                {autoSync.retry ? (
                  <Button type="button" variant="outline" onClick={autoSync.retry}>
                    Try again
                  </Button>
                ) : null}
              </p>
            ) : null}
          </div>
        </Grow>
        <div part="form.actions" className={themed ? 'sheet-actions' : 'cluster-sync-actions'}>
          {dirty || (enabled && !reviewed) ? (
            <Button type="submit" intent="primary" disabled={busy || autoSync.pending || (enabled && !selected.length)}>
              Save
            </Button>
          ) : host.plan?.categories.length ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy || autoSync.pending || dirty || !enabled || !host.available || !host.plan.usesYourAccount || !host.plan.trustCurrent}
              onClick={() => {
                void run(async (signal) => {
                  const result = await runClusterSync(host, signal);
                  if (result.status !== 'synced')
                    throw new Error(result.status === 'unavailable' ? 'That server did not answer.' : 'Not everything was synced.');
                }, 'Selected settings synced. Each server keeps its own identity and data.');
              }}
            >
              Sync now
            </Button>
          ) : null}
        </div>
      </form>
      {host.plan?.results.some((result) => !['applied', 'unchanged'].includes(result.status) || Boolean(result.skippedApps)) ? (
        <ul className="cluster-sync-results">
          {host.plan.results
            .filter((result) => !['applied', 'unchanged'].includes(result.status) || Boolean(result.skippedApps))
            .map((result) => (
              <li key={result.category}>
                <strong>{syncCategoryNames[result.category]}</strong>
                <span>
                  {resultLabels[result.status]}
                  {result.skippedApps
                    ? `${resultLabels[result.status] ? ' · ' : ''}${result.skippedApps} unmatched app${result.skippedApps === 1 ? '' : 's'} skipped`
                    : ''}
                </span>
              </li>
            ))}
        </ul>
      ) : null}
    </article>
  );
}
export function ClusterSyncSettings() {
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const themed = useThemed();
  const running = useRef(false);
  const mounted = useRef(true);
  const abort = useRef<AbortController | null>(null);
  const status = useQuery({
    queryKey: clusterSyncKey(user?.id),
    queryFn: ({ signal }) => readClusterSync(signal),
    enabled: visible && user?.operator === true,
    retry: false,
    refetchIntervalInBackground: false,
    refetchInterval: (query) =>
      visible && !(query.state.error instanceof ClusterSyncError && [401, 403, 404].includes(query.state.error.status)) ? 15_000 : false,
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abort.current?.abort();
    };
  }, []);
  const run: Run = async (work) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    const controller = new AbortController();
    abort.current = controller;
    try {
      await work(controller.signal);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'The settings were not synced.');
    } finally {
      running.current = false;
      abort.current = null;
      if (mounted.current) {
        setBusy(false);
        void status.refetch();
      }
    }
  };
  if (user?.operator !== true || status.data?.role === 'standalone' || (status.data?.role === 'admin' && !status.data.hosts.length)) return null;
  const about = status.data?.role === 'member' ? 'What the main server may set here.' : 'Use the settings of this server on the others.';
  const content = (
    <div className={themed ? 'sheet-list' : 'cluster-sync-content'}>
      {status.isPending ? <output>Reading settings sync…</output> : null}
      {status.isError || error ? (
        <p part="notice" data-level="warning" className="cluster-sync-warning" role="alert">
          {error || status.error?.message}
        </p>
      ) : null}
      {status.data?.role === 'member' ? (
        <Receiving key={status.data.receiving.revision} value={status.data.receiving} busy={busy || status.isError} run={run} />
      ) : null}
      {status.data?.role === 'admin'
        ? status.data.hosts.map((host) => (
            <ClusterSyncHostChoices
              key={JSON.stringify([host.id, host.plan?.categories, host.plan?.usesYourAccount, host.plan?.trustCurrent])}
              host={host}
              busy={busy || status.isError}
              run={run}
            />
          ))
        : null}
    </div>
  );
  if (themed)
    return (
      <SheetCard heading="cluster-sync-heading" title="Settings sync" tab="Management" about={about}>
        {content}
      </SheetCard>
    );
  return (
    <section className="cluster-settings-section cluster-sync-settings" aria-labelledby="cluster-sync-heading">
      <div className="cluster-settings-heading">
        <div>
          <h2 id="cluster-sync-heading">Settings sync</h2>
          <p>{about}</p>
        </div>
      </div>
      {content}
    </section>
  );
}
