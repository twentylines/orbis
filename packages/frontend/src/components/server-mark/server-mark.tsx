import type { ServerColour, ServerLook } from '@runtipi/common/schemas/cluster';
import type { HostTelemetry } from '@runtipi/common/schemas';
import { useQuery } from '@tanstack/react-query';
import { IconServer } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState, type ReactNode } from 'react';
import { type Cluster, useOptionalCluster } from '@/desktop/cluster';
import { readJson } from '@/lib/dashboard-json';
import { useThemed } from '@/modules/themes/theme-box';
import { OperatingSystemArtwork } from '@/modules/updates/pages/operating-system-artwork';
import { ServerPicture } from './server-picture';
import './server-mark.css';

const inOrder: ServerColour[] = ['blue', 'orange', 'violet', 'teal', 'rose', 'amber', 'green', 'slate'];
const everyone = (cluster: Cluster | undefined) => [...(cluster?.servers ?? []), ...(cluster?.others ?? [])];

/** Every server of a cluster gets a colour of its own until somebody chooses a picture. All of them come to the same colours. */
export function colourOf(cluster: Cluster | undefined, id: string) {
  const ids = [...new Set(everyone(cluster).map((server) => server.id))].sort();
  return inOrder[Math.max(0, ids.indexOf(id)) % inOrder.length] ?? 'blue';
}
export const lookOf = (cluster: Cluster | undefined, id: string) => everyone(cluster).find((server) => server.id === id)?.look;

function Automatic({ id, local, cluster }: { id: string; local: boolean; cluster: Cluster | undefined }) {
  const path = local ? '/api/system/host-telemetry' : `/api/cluster/servers/${encodeURIComponent(id)}/read/host-telemetry`;
  const host = useQuery({
    queryKey: ['host-telemetry', path],
    queryFn: ({ signal }) => readJson<HostTelemetry>(path, signal, 'Unable to read host devices'),
    enabled: local || cluster?.role === 'admin',
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  }).data;
  return <ServerPicture device={host?.available && host.battery ? 'laptop' : 'server'} colour={colourOf(cluster, id)} />;
}

export function LookPicture({ id, look, instead }: { id: string; look: ServerLook; instead?: ReactNode }) {
  const [broken, setBroken] = useState('');
  if (look.kind === 'device') return <ServerPicture device={look.device} colour={look.colour} />;
  if (look.kind === 'system') return <OperatingSystemArtwork compact name={look.system} />;
  const source = `/api/cluster/servers/${encodeURIComponent(id)}/picture?v=${look.picture ?? ''}`;
  return broken === source ? instead : <img src={source} alt="" onError={() => setBroken(source)} />;
}

/** The picture of a server. `instead` stands there while nobody has chosen one. */
export function ServerMark({ id, className, instead }: { id: string; className?: string; instead?: ReactNode }) {
  const cluster = useOptionalCluster()?.data;
  const themed = useThemed();
  const known = everyone(cluster).find((server) => server.id === id);
  const automatic =
    instead ??
    (themed ? <IconServer stroke={1.5} /> : <Automatic id={id} local={!id || known?.local === true || id === cluster?.localId} cluster={cluster} />);
  return (
    <span part="card.icon" className={clsx('server-mark', className)} aria-hidden="true">
      {known?.look ? <LookPicture id={id} look={known.look} instead={automatic} /> : automatic}
    </span>
  );
}
