import * as Tabs from '@radix-ui/react-tabs';
import { useEffect } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useCluster } from '@/desktop/cluster';
import { useDockSections } from '@/desktop/dock-sections';
import { ServerCards } from '@/desktop/server-cards';
import { awayWord, useServerStates } from '@/desktop/server-state';
import { monitorPerformanceResource, monitorSection, monitorSections, MonitorWorkspace } from '../pages/monitor-navigation';
import { Drives } from './drives';
import { Overview } from './overview';
import { Performance, type Resource } from './performance';
import { useBoard } from './readings';
import { Sensors } from './sensors';
import { Usage } from './usage';
import './monitor-board.css';

export const boardSections = monitorSections.filter(({ value }) => value !== 'devices');
type Section = Exclude<(typeof monitorSections)[number]['value'], 'devices'>;

/** Where an address leads. Drives and connections stood in a section of their own before. */
export function boardPlace(search: string, hash: string): { section: Section; resource: Resource } {
  const params = new URLSearchParams(search);
  const metric = params.get('metric');
  const section = monitorSection(params.get('section'), hash);
  if (section !== 'devices') return { section, resource: metric === 'storage' && !hash ? 'storage' : monitorPerformanceResource(metric, hash) };
  const network = hash.includes('network') || (hash === '#device-history' && params.get('hostDevice')?.startsWith('network:'));
  return { section: 'performance', resource: network ? 'network' : 'storage' };
}

export function MonitorBoard() {
  const { data, selectedId, select } = useCluster();
  const { pathname, search, hash, state: moment } = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { section, resource } = boardPlace(search, hash);
  const board = useBoard(section === 'overview' || section === 'performance');
  const { telemetry, path } = board;
  const silent = telemetry.isError && !telemetry.data;
  const chosen = data?.servers.find((server) => server.id === selectedId && !server.local);
  const [state] = useServerStates(chosen ? [chosen] : []);
  const away = telemetry.isError && state?.kind === 'offline';

  const go = (next: Partial<{ section: string; metric: string }>, replace = true) => {
    const to = new URLSearchParams(params);
    for (const [key, value] of Object.entries(next)) to.set(key, value);
    navigate({ pathname, search: to.toString(), hash: '' }, { replace, preventScrollReset: true, state: moment });
  };
  const choose = (value: string) => {
    if (!boardSections.some((item) => item.value === value)) return;
    go({ section: value });
  };
  const watch = (metric: Resource) => go({ section: 'performance', metric });
  // biome-ignore lint/correctness/useExhaustiveDependencies: An old address is rewritten once, when it arrives.
  useEffect(() => {
    if (hash) go({ section, ...(section === 'performance' && { metric: resource }) });
  }, [hash]);
  useDockSections({
    path: '/monitor',
    label: 'Monitor',
    items: boardSections.map(({ value, label }) => ({ id: value, label })),
    current: section,
    choose,
  });

  return (
    <MonitorWorkspace section={section} sections={boardSections} onSection={choose}>
      <ServerCards label="Server to watch" selectedId={selectedId} onSelect={(id) => select?.(id)} onReading={watch} />
      {away ? (
        <output className="monitor-away">{`${chosen?.name} is ${awayWord(state)}`}</output>
      ) : telemetry.isError ? (
        <p className="monitor-note" role="alert">
          {telemetry.data ? 'The server does not answer. These are its last readings.' : 'The server does not answer.'}{' '}
          <button type="button" className="monitor-plain" aria-busy={telemetry.isFetching} onClick={() => void telemetry.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {boardSections.map(({ value }) => (
        <Tabs.Content part="tab.panel" key={value} value={value} className="monitor-section-panel monitor-board">
          {away || (silent && (value === 'overview' || value === 'performance')) ? null : value === 'overview' ? (
            <Overview board={board} />
          ) : value === 'usage' ? (
            <Usage key={path} />
          ) : value === 'performance' ? (
            <Performance board={board} resource={resource} onResource={watch} />
          ) : value === 'drives' ? (
            <Drives key={path} />
          ) : (
            <Sensors board={board} />
          )}
        </Tabs.Content>
      ))}
    </MonitorWorkspace>
  );
}
