import { formatBytes } from '@/lib/format-bytes';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { createSearchMatcher } from '@runtipi/common/search';
import { orbisServiceLabel, type ContainerReading } from '@runtipi/common/schemas/container-telemetry';
import { memo, useContext, useRef, useState, type ComponentType, type ReactNode, type RefObject } from 'react';
import type { ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import type { AppInfo } from '@/types/app.types';
import { useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useContainerTelemetry } from '@/desktop/containers';
import { appDockerHealth, healthMark } from '@/desktop/container-health';
import { PastTime } from '@/desktop/past-time';
import { useAppContext } from '@/context/app-context';
import { useServerPath } from '@/desktop/cluster-data';
import { IconBrandDocker } from '@tabler/icons-react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { ContainerResourceFocus } from './container-resource-focus';
import { containerHealthFilter, withContainerHealthFilter, type ContainerHealthFilter } from './container-health-filter';
import { useResourceRanking } from '@/desktop/resource-ranking';
import './container-resources.css';
import '../docker-health/docker-health.css';

export type ResourceMetric = 'cpuPercent' | 'memoryBytes';

type ResourceSortProps = {
  label: string;
  className?: string;
  sort: ResourceMetric;
  onChange: (metric: ResourceMetric) => void;
};

export function ResourceSort({ label, className = '', sort, onChange }: ResourceSortProps) {
  return (
    <fieldset className={`container-resources-sort ${className}`}>
      <legend className="visually-hidden">{label}</legend>
      <span className="container-resources-sort-label" aria-hidden="true">
        Sort by
      </span>
      <SelectionGroup>
        <button part="button" type="button" aria-pressed={sort === 'cpuPercent'} onClick={() => onChange('cpuPercent')}>
          <span part="button.label" className="orbis-control-label">
            CPU
          </span>
        </button>
        <button part="button" type="button" aria-pressed={sort === 'memoryBytes'} onClick={() => onChange('memoryBytes')}>
          <span part="button.label" className="orbis-control-label">
            Memory
          </span>
        </button>
      </SelectionGroup>
    </fieldset>
  );
}

/** What only the full list needs: everything that opens or moves. */
export type FullList = {
  StatusChoice: ComponentType<{ filter: ContainerHealthFilter; choose: (value: ContainerHealthFilter) => void }>;
  List: ComponentType<{ expanded: string[]; setExpanded: (ids: string[]) => void; children: ReactNode }>;
  Entry: ComponentType<{
    item: ContainerReading;
    label: string;
    health: ReturnType<typeof appDockerHealth>;
    needsAttention: boolean;
    address: string | undefined;
    expanded: boolean;
    restart: ((anchor: HTMLButtonElement, point: ConfirmationPoint | undefined) => void) | undefined;
    children: ReactNode;
  }>;
  Restart: ComponentType<{
    anchor: RefObject<HTMLButtonElement | null>;
    point?: ConfirmationPoint;
    info: AppInfo;
    isOpen: boolean;
    onClose: () => void;
  }>;
};
const PlainList: FullList['List'] = ({ children }) => children;

export const ContainerReadings = memo(function ContainerReadings({
  full,
  compact = !full,
  appUrn,
  home,
}: {
  full?: FullList;
  compact?: boolean;
  appUrn?: string;
  home?: boolean;
}) {
  const List = full?.List ?? PlainList;
  const telemetry = useContainerTelemetry(home ? 'home' : 'metrics');
  const apps = useQuery(getInstalledAppsOptions());
  const { user } = useAppContext();
  const past = useContext(PastTime) !== null;
  const local = useServerPath()('/api/system/containers') === '/api/system/containers';
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const filter = containerHealthFilter(searchParams.get('health'));
  const [limit, setLimit] = useState(12);
  const changeFilter = (value: ContainerHealthFilter) => {
    setLimit(12);
    setSearchParams(withContainerHealthFilter(searchParams, value), { replace: true, preventScrollReset: true });
  };
  const [restartReview, setRestartReview] = useState<{ urn: string; point?: ConfirmationPoint; open: boolean } | null>(null);
  const restartAnchor = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const restartApp = apps.data?.installed.find(({ info }) => info.urn === restartReview?.urn);
  const [sort, setSort] = useState<ResourceMetric>('cpuPercent');
  const list = useRef<HTMLOListElement>(null);
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const names = new Map(apps.data?.installed.map(({ info }) => [info.urn, info.name]));
  // Older cluster members only send the Docker identity.
  const labelFor = (item: ContainerReading) => (item.appUrn ? names.get(item.appUrn) : (item.displayName ?? orbisServiceLabel(item))) ?? item.name;
  const containers = (telemetry.data?.containers ?? []).filter((item) => !appUrn || item.appUrn === appUrn);
  const searchTerm = search.trim();
  const match = createSearchMatcher(search);
  const ordered = containers
    .filter(
      (item) =>
        compact ||
        ((filter === 'all' ||
          (filter === 'attention'
            ? ['unhealthy', 'starting', 'partial'].includes(appDockerHealth([item]).state)
            : filter === 'running'
              ? item.state === 'running'
              : item.state !== 'running')) &&
          match(item.name, labelFor(item)) > 0),
    )
    .sort((left, right) => (right[sort] ?? -1) - (left[sort] ?? -1) || left.name.localeCompare(right.name));
  const ranking = useResourceRanking(ordered, list);
  const visible = compact ? ranking.items.filter((item) => item.state === 'running').slice(0, 4) : ranking.items.slice(0, limit);
  const maximum = Math.max(1, ...visible.map((item) => item[sort] ?? 0));
  const unavailable = telemetry.isError || telemetry.data?.available === false;
  const counts = containers.reduce(
    (counts, item) => {
      if (['unhealthy', 'starting', 'partial'].includes(appDockerHealth([item]).state)) counts.attention++;
      if (item.state === 'running') counts.running++;
      else counts.stopped++;
      return counts;
    },
    { attention: 0, running: 0, stopped: 0 },
  );

  return (
    <section
      ref={panel}
      part="section"
      tabIndex={-1}
      data-dialog-focus-fallback
      className={`container-resources ${compact ? 'is-compact' : ''}`}
      id={compact ? undefined : 'containers'}
      aria-label="Docker resource usage"
    >
      <div className="container-resources-toolbar">
        <div className="container-resources-heading">
          <h2 part="section.title" ref={heading} tabIndex={-1}>
            <IconBrandDocker size={20} aria-hidden="true" />
            <span className="orbis-control-label">{compact ? 'Usage' : 'Container health and usage'}</span>
          </h2>
        </div>
        <ResourceSort label="Sort containers by" sort={sort} onChange={setSort} />
      </div>
      {compact ? null : (
        <SelectionGroup as="fieldset" className="container-health-overview">
          <legend className="visually-hidden">Container status</legend>
          <button part="button" type="button" aria-pressed={filter === 'all'} onClick={() => changeFilter('all')}>
            <span part="button.label">All</span>
            <strong>{containers.length}</strong>
          </button>
          <button
            part="button"
            type="button"
            aria-pressed={filter === 'attention'}
            onClick={() => {
              changeFilter(filter === 'attention' ? 'all' : 'attention');
            }}
          >
            <span part="button.label">Needs attention</span>
            <strong>{counts.attention}</strong>
          </button>
          <button
            part="button"
            type="button"
            aria-pressed={filter === 'running'}
            onClick={() => {
              changeFilter(filter === 'running' ? 'all' : 'running');
            }}
          >
            <span part="button.label">Running</span>
            <strong>{counts.running}</strong>
          </button>
          <button
            part="button"
            type="button"
            aria-pressed={filter === 'stopped'}
            onClick={() => {
              changeFilter(filter === 'stopped' ? 'all' : 'stopped');
            }}
          >
            <span part="button.label">Stopped</span>
            <strong>{counts.stopped}</strong>
          </button>
        </SelectionGroup>
      )}
      {compact ? null : (
        <div className="container-resource-filters">
          <input
            part="field"
            type="search"
            className="form-control"
            aria-label="Find a container"
            placeholder="Find a container"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setLimit(12);
            }}
          />
          {full ? <full.StatusChoice filter={filter} choose={changeFilter} /> : null}
        </div>
      )}
      {compact ? null : (
        <details className="container-resources-note">
          <summary>
            <DisclosureIndicator size={16} />
            About these readings
          </summary>
          <p>
            CPU: 100% is one logical processor. Memory excludes reclaimable file cache. Host process and container readings overlap; this list covers
            Docker containers only.
          </p>
          <p>Readings stay live while you use this list. Rows keep their positions until you leave it.</p>
        </details>
      )}
      {unavailable ? (
        <div part="notice" data-level="error" className="container-resources-notice">
          <p part="notice.text" role="alert">
            Docker readings are unavailable. {telemetry.data?.containers.length ? 'Previous readings may be stale.' : ''}
          </p>
          <button
            part="button"
            type="button"
            className="container-resource-action container-resource-retry"
            aria-busy={telemetry.isFetching}
            onClick={() => telemetry.refetch({ cancelRefetch: false })}
          >
            {telemetry.isFetching ? 'Checking…' : 'Retry'}
          </button>
        </div>
      ) : null}
      {telemetry.isPending ? <LoadingRows label="Reading Docker containers" rows={compact ? 3 : 5} /> : null}
      {!telemetry.isPending && !unavailable && !visible.length ? (
        <output part="empty" className="container-resources-empty">
          {searchTerm
            ? 'No containers match your search and status filter.'
            : filter === 'attention' && !compact
              ? 'No containers need attention.'
              : filter === 'running' || compact
                ? 'No running containers.'
                : filter === 'stopped'
                  ? 'No stopped containers.'
                  : appUrn
                    ? 'No containers found for this app.'
                    : 'No Docker containers found.'}
        </output>
      ) : null}
      <ContainerResourceFocus list={list} fallback={heading} scope={panel}>
        <List expanded={expanded} setExpanded={setExpanded}>
          <ol part="list" data-orientation="vertical" className="container-resource-list" ref={list} {...ranking.interaction}>
            {visible.map((item) => {
              const label = labelFor(item);
              const health = appDockerHealth([item]);
              const cpu =
                item.cpuPercent === null
                  ? item.state === 'running' && !past
                    ? item.statsAvailable
                      ? 'Sampling…'
                      : 'Unavailable'
                    : '—'
                  : `${item.cpuPercent.toFixed(1)}%`;
              const memory = item.memoryBytes === null ? '—' : formatBytes(item.memoryBytes);
              const urn = item.appUrn;
              const canOpen = !appUrn && urn && names.has(urn);
              const needsAttention = ['unhealthy', 'starting'].includes(health.state);
              const canRestart = !unavailable && local && user.operator && urn && names.has(urn) && needsAttention;
              const reading = (
                <>
                  <span className="container-resource-name">
                    <strong part="list.item.label">{label}</strong>
                    <span part="list.item.detail" className="container-resource-meta">
                      {item.appUrn && label !== item.name ? <small>{item.name}</small> : null}
                      {compact ? null : (
                        <span part="status" {...healthMark(health)} className="docker-health" data-health={health.state}>
                          <i part="status.icon" aria-hidden="true" />
                          <span part="status.label">{health.label}</span>
                        </span>
                      )}
                    </span>
                  </span>
                  <span part="facts" className="container-resource-values">
                    <span>
                      <small part="facts.name">CPU</small>
                      <b part="facts.value">{cpu}</b>
                    </span>
                    <span>
                      <small part="facts.name">Memory</small>
                      <b part="facts.value">{memory}</b>
                    </span>
                  </span>
                  <span part="meter" className="container-resource-bar" aria-hidden="true">
                    <i part="meter.bar" style={{ width: `${(Math.max(0, item[sort] ?? 0) / maximum) * 100}%` }} />
                  </span>
                </>
              );
              return compact || !full ? (
                <li key={item.id} part="list.item" {...healthMark(health)} data-container={item.name}>
                  {reading}
                </li>
              ) : (
                <full.Entry
                  key={item.id}
                  item={item}
                  label={label}
                  health={health}
                  needsAttention={needsAttention}
                  address={
                    canOpen ? `/apps/${encodeURIComponent(urn.split(':')[1] ?? '')}/${encodeURIComponent(urn.split(':')[0] ?? '')}` : undefined
                  }
                  expanded={expanded.includes(item.id)}
                  restart={
                    canRestart
                      ? (anchor, point) => {
                          restartAnchor.current = anchor;
                          setRestartReview({ urn, point, open: true });
                        }
                      : undefined
                  }
                >
                  {reading}
                </full.Entry>
              );
            })}
          </ol>
        </List>
      </ContainerResourceFocus>
      {!compact && ordered.length > visible.length ? (
        <button part="button" type="button" className="container-retry" onClick={() => setLimit((value) => value + 12)}>
          Show 12 more · {ordered.length - visible.length} remaining
        </button>
      ) : null}
      {restartApp && full ? (
        <full.Restart
          anchor={restartAnchor}
          point={restartReview?.point}
          info={restartApp.info}
          isOpen={Boolean(restartReview?.open)}
          onClose={() => setRestartReview((review) => (review?.open ? { ...review, open: false } : review))}
        />
      ) : null}
      {!compact && telemetry.data ? (
        <p className="container-resources-note">
          {visible.length} of {ordered.length} matching containers · Sampled {new Date(telemetry.data.sampledAt).toLocaleTimeString()}
          {telemetry.data.omitted > 0 ? ` · Showing 200 containers; ${telemetry.data.omitted} omitted` : ''}
          {unavailable ? ' · Stale' : ''}
        </p>
      ) : null}
    </section>
  );
});
