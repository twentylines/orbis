import { useState } from 'react';
import type { AssistantFrom, ClusterArrangement, ClusterChange } from '@runtipi/common/schemas/cluster';
import { useMutation } from '@tanstack/react-query';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { clusterRequest, useCluster, type Cluster, type ClusterServer } from '@/desktop/cluster';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';

const arrangements: { id: ClusterArrangement; name: string; about: string }[] = [
  { id: 'main', name: 'One main server', about: 'It manages the others.' },
  { id: 'equal', name: 'All equal', about: 'Each one manages the others. They share look, theme and update settings.' },
];
const allowances: { id: AssistantFrom; name: string }[] = [
  { id: 'nobody', name: 'Nothing' },
  { id: 'ask', name: 'What you allow' },
  { id: 'all', name: 'Everything' },
];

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
  return (
    <div className="cluster-arrangement">
      <div className="cluster-arrangement-choices" role="radiogroup" aria-label="Who is in charge">
        {arrangements.map(({ id, name, about }) => (
          // biome-ignore lint/a11y/useSemanticElements: The whole card is the choice.
          <button
            key={id}
            type="button"
            role="radio"
            part="card"
            aria-checked={shown.arrangement === id}
            disabled={change.isPending}
            onClick={() => ask({ arrangement: id, mainId })}
          >
            <strong part="card.title">{name}</strong>
            <span>{about}</span>
          </button>
        ))}
      </div>
      {arrangement === 'main' ? (
        <Select value={shown.mainId} disabled={change.isPending} onValueChange={(id) => ask({ arrangement: 'main', mainId: id })}>
          <SelectTrigger label="Main server">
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
      ) : null}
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
    </div>
  );
}

function Allowance({ server }: { server: ClusterServer }) {
  const { refetch } = useCluster();
  const change = useMutation({
    mutationFn: (assistantFrom: AssistantFrom) => clusterRequest(`/servers/${encodeURIComponent(server.id)}/assistant`, 'PUT', { assistantFrom }),
    onSettled: () => refetch(),
  });
  return (
    <li part="card">
      <strong part="card.title">{server.name}</strong>
      <Select
        value={change.isPending ? change.variables : server.assistantFrom}
        disabled={change.isPending}
        onValueChange={(next) => change.mutate(next as AssistantFrom)}
      >
        <SelectTrigger fitContent aria-label={`The assistant on ${server.name} may do here`}>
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
      {change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
    </li>
  );
}

export const ClusterAssistantSettings = ({ others }: { others: ClusterServer[] }) => (
  <ul className="cluster-settings-servers cluster-allowances">
    {others.map((server) => (
      <Allowance key={server.id} server={server} />
    ))}
  </ul>
);
