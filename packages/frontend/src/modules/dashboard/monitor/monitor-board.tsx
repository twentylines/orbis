import * as Tabs from '@radix-ui/react-tabs';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useCluster } from '@/desktop/cluster';
import { useDockSections } from '@/desktop/dock-sections';
import { ServerCards, type ServerReading } from '@/desktop/server-cards';
import { monitorPerformanceResource, monitorSection, monitorSections, MonitorWorkspace } from '../pages/monitor-navigation';
import { Drives } from './drives';
import { Overview } from './overview';
import { Performance, type Resource } from './performance';
import { useBoard } from './readings';
import { UseChart } from './resource-charts';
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
  const { selectedId, select } = useCluster();
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { section, resource } = boardPlace(search, hash);
  const [chart, setChart] = useState<'cpu' | 'memory' | null>(null);
  const [first] = useState<string>(section);
  const [moved, setMoved] = useState(false);
  const board = useBoard(section === 'overview' || section === 'performance' || chart !== null);
  const { telemetry, path } = board;
  const silent = telemetry.isError && !telemetry.data;

  const go = (next: Partial<{ section: string; metric: string }>, replace = true) => {
    const to = new URLSearchParams(params);
    for (const [key, value] of Object.entries(next)) to.set(key, value);
    navigate({ pathname, search: to.toString(), hash: '' }, { replace, preventScrollReset: true, state });
  };
  const choose = (value: string) => {
    if (!boardSections.some((item) => item.value === value)) return;
    setMoved(true);
    setChart(null);
    go({ section: value });
  };
  const watch = (metric: Resource) => {
    setMoved(true);
    setChart(null);
    go({ section: 'performance', metric });
  };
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
  const onReading = (reading: ServerReading) => {
    if (reading === 'storage' || reading === 'network' || section === 'performance') watch(reading);
    else setChart((now) => (now === reading ? null : reading));
  };
  const [last, setLast] = useState(chart ?? 'cpu');
  if (chart && chart !== last) setLast(chart);

  return (
    <MonitorWorkspace section={section} sections={boardSections} onSection={choose}>
      <ServerCards label="Server to watch" selectedId={selectedId} onSelect={(id) => select?.(id)} reading={chart} onReading={onReading} />
      <div className="monitor-slot" data-open={chart !== null || undefined} inert={chart === null}>
        <div className="monitor-box" data-chart>
          {chart || moved ? <UseChart board={board} field={chart ?? last} /> : null}
        </div>
      </div>
      {telemetry.isError ? (
        <p className="monitor-note" role="alert">
          {telemetry.data ? 'The server does not answer. These are its last readings.' : 'The server does not answer.'}{' '}
          <button type="button" className="monitor-plain" aria-busy={telemetry.isFetching} onClick={() => void telemetry.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {boardSections.map(({ value }) => (
        <Tabs.Content
          part="tab.panel"
          key={value}
          value={value}
          className="monitor-section-panel monitor-board"
          data-enters={moved || value !== first || undefined}
        >
          {silent && (value === 'overview' || value === 'performance') ? null : value === 'overview' ? (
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
