import { useThemed } from '@/modules/themes/theme-box';
import { SettingCard, SettingChoiceRow, SettingRow, SettingSwitchRow } from '../components/setting-rows/setting-rows';
import { useState } from 'react';
import { type AssistantFrom, type ClusterArrangement, type ClusterChange, type SharedSetting, sharedSettings } from '@runtipi/common/schemas/cluster';
import { useMutation } from '@tanstack/react-query';
import { ServerMark } from '@/components/server-mark/server-mark';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { clusterRequest, useCluster, type Cluster, type ClusterServer } from '@/desktop/cluster';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';

const arrangements: { id: ClusterArrangement; name: string; about: string }[] = [
  { id: 'main', name: 'One main server', about: 'It manages the others.' },
  { id: 'equal', name: 'All equal', about: 'Each one manages the others.' },
];
const allowances: { id: AssistantFrom; name: string }[] = [
  { id: 'nobody', name: 'Nothing' },
  { id: 'ask', name: 'Ask first' },
  { id: 'all', name: 'Everything' },
];

const shared: Record<SharedSetting, { name: string; about: string }> = {
  customisation: { name: 'Look', about: 'Colours, display and menu bar' },
  theme: { name: 'Theme', about: 'The theme that is in use' },
  'orbis-updates': { name: 'Orbis updates', about: 'Whether Orbis updates itself' },
  'app-updates': { name: 'App updates', about: 'Whether apps update themselves' },
  schedules: { name: 'Update times', about: 'When Orbis and the apps update' },
};

/** What this server has in common with the ones it is equal to. */
export function ClusterSharedSettings({ separate = [] }: { separate?: SharedSetting[] }) {
  const { refetch } = useCluster();
  const change = useMutation({
    mutationFn: (next: SharedSetting[]) => clusterRequest('/separate', 'PUT', { separate: next }),
    onSettled: () => refetch(),
  });
  const shown = change.isPending ? change.variables : separate;
  return (
    <SettingCard id="cluster-shared-heading" title="Same on all servers" tab="Management">
      {sharedSettings.map((key) => (
        <SettingSwitchRow
          key={key}
          label={shared[key].name}
          detail={shown.includes(key) ? 'This server keeps its own' : shared[key].about}
          checked={!shown.includes(key)}
          disabled={change.isPending}
          onCheckedChange={(on) => change.mutate(on ? shown.filter((entry) => entry !== key) : [...shown, key])}
        />
      ))}
      {change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
    </SettingCard>
  );
}

/** Who manages whom. Only shown where it can be changed. */
export function ClusterArrangementSettings({ cluster, localName }: { cluster: Cluster; localName: string }) {
  const { refetch } = useCluster();
  const [wish, setWish] = useState<ClusterChange | null>(null);
  const { arrangement = 'main', localId, others = [], admin } = cluster;
  const mainId = cluster.isMain ? localId : (admin?.id ?? localId);
  const servers = [{ id: localId, name: localName }, ...others];
  const nameOf = (id: string | undefined) => servers.find((server) => server.id === id)?.name ?? 'The main server';
  const change = useMutation({
    mutationFn: (body: ClusterChange) => clusterRequest('/arrangement', 'PUT', body),
    onSettled: () => refetch(),
  });
  const shown = change.isPending ? change.variables : { arrangement, mainId };
  const ask = (next: ClusterChange) => {
    change.reset();
    if (next.arrangement !== arrangement || next.mainId !== mainId) setWish(next);
  };
  const lost = change.error && /two main servers/.test(change.error.message) ? change.variables : undefined;
  const questions = (
    <>
      {change.error && !lost ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
      <ConfirmDialog
        size="md"
        isOpen={wish !== null}
        onClose={() => setWish(null)}
        title={wish?.arrangement === 'equal' ? 'Make all servers equal?' : `Make ${nameOf(wish?.mainId)} the main server?`}
        submitLabel={wish?.arrangement === 'equal' ? 'Make equal' : 'Change'}
        intent="primary"
        onConfirm={() => {
          if (wish) change.mutate(wish);
          setWish(null);
        }}
      >
        {wish?.arrangement === 'equal'
          ? 'The owner of any of them can then manage all of them. The newest look, theme and update settings are used on every server.'
          : 'Only that server can manage the others then, and only there you can change this again.'}
      </ConfirmDialog>
      <ConfirmDialog
        size="sm"
        isOpen={lost !== undefined}
        onClose={() => change.reset()}
        title={`${nameOf(mainId)} is offline`}
        submitLabel="Change anyway"
        intent="warning"
        onConfirm={() => {
          if (lost) change.mutate({ ...lost, replaceLostMain: mainId });
        }}
      >
        Two servers can be in charge until it is back.
      </ConfirmDialog>
    </>
  );
  const main = (
    <Select value={shown.mainId} disabled={change.isPending} onValueChange={(id) => ask({ arrangement: 'main', mainId: id })}>
      <SelectTrigger aria-labelledby="cluster-main-server">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {servers.map(({ id, name }) => (
          <SelectItem key={id} value={id}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  if (useThemed())
    return (
      <SettingCard id="cluster-arrangement-heading" title="Who is in charge" tab="Management">
        <SettingChoiceRow
          label="In charge"
          detail={arrangements.find(({ id }) => id === shown.arrangement)?.about}
          value={shown.arrangement}
          options={arrangements.map(({ id, name }) => ({ value: id, label: name }))}
          disabled={change.isPending}
          onChange={(id) => ask({ arrangement: id, mainId })}
        />
        {arrangement === 'main' ? (
          <SettingRow label="Main server" labelId="cluster-main-server" field>
            {main}
          </SettingRow>
        ) : null}
        {questions}
      </SettingCard>
    );
  return (
    <section className="cluster-settings-section" aria-labelledby="cluster-arrangement-heading">
      <div className="cluster-settings-heading" data-wide>
        <div>
          <h2 id="cluster-arrangement-heading">Who is in charge</h2>
          <p>{arrangements.find(({ id }) => id === shown.arrangement)?.about}</p>
        </div>
        <SelectionGroup className="cluster-choice equal-choice" role="radiogroup" aria-label="Who is in charge">
          {arrangements.map(({ id, name }) => (
            // biome-ignore lint/a11y/useSemanticElements: The selection moves between the buttons.
            <button
              key={id}
              type="button"
              role="radio"
              part="button"
              aria-checked={shown.arrangement === id}
              data-selection-active={shown.arrangement === id}
              disabled={change.isPending}
              onClick={() => ask({ arrangement: id, mainId })}
            >
              <span className="orbis-control-label">{name}</span>
            </button>
          ))}
        </SelectionGroup>
      </div>
      {arrangement === 'main' ? (
        <div className="cluster-settings-line">
          <ServerMark id={shown.mainId ?? mainId} />
          <strong id="cluster-main-server">Main server</strong>
          {main}
        </div>
      ) : null}
      {questions}
    </section>
  );
}

function Allowance({ server }: { server: ClusterServer }) {
  const { refetch } = useCluster();
  const change = useMutation({
    mutationFn: (assistantFrom: AssistantFrom) => clusterRequest(`/servers/${encodeURIComponent(server.id)}/assistant`, 'PUT', { assistantFrom }),
    onSettled: () => refetch(),
  });
  const choice = (
    <Select
      value={change.isPending ? change.variables : (server.assistantFrom ?? 'nobody')}
      disabled={change.isPending}
      onValueChange={(next) => change.mutate(next as AssistantFrom)}
    >
      <SelectTrigger aria-label={`The assistant on ${server.name} may do here`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {allowances.map(({ id, name }) => (
          <SelectItem key={id} value={id}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  const problem = change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null;
  if (useThemed())
    return (
      <SettingRow label={server.name} problem={problem} field>
        {choice}
      </SettingRow>
    );
  return (
    <li part="card" className="cluster-settings-line">
      <ServerMark id={server.id} />
      <strong part="card.title">{server.name}</strong>
      {choice}
      {problem}
    </li>
  );
}

export function ClusterAssistantSettings({ others }: { others: ClusterServer[] }) {
  const rows = others.map((server) => <Allowance key={server.id} server={server} />);
  return useThemed() ? rows : <ul className="cluster-settings-lines">{rows}</ul>;
}
