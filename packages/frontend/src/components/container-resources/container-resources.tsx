import { formatBytes } from '@/lib/format-bytes';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { createSearchMatcher } from '@runtipi/common/search';
import { orbisServiceLabel, type ContainerReading } from '@runtipi/common/schemas/container-telemetry';
import { memo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useContainerTelemetry } from '@/desktop/containers';
import { appDockerHealth, containerHealthReason, containerStatus } from '@/desktop/container-health';
import { useAppContext } from '@/context/app-context';
import { useServerPath } from '@/desktop/cluster-data';
import { AppLifecycleDialog } from '@/modules/app/components/dialogs/app-lifecycle-dialog';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { IconBrandDocker, IconFileText, IconRefresh } from '@tabler/icons-react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { ContainerResourceFocus } from './container-resource-focus';
import { containerHealthFilter, withContainerHealthFilter, type ContainerHealthFilter } from './container-health-filter';
import { useResourceRanking } from '@/desktop/resource-ranking';
import * as Accordion from '@radix-ui/react-accordion';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { revealPageFocus } from '@/desktop/window-viewport';
import './container-resources.css';
import '../docker-health/docker-health.css';

function ResourceDetailsMotion({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  const body = useRef<HTMLDivElement>(null);
  const reduced = prefersReducedMotion();
  return (
    <motion.div
      ref={body}
      inert={!present}
      aria-hidden={!present}
      style={{ overflow: 'hidden' }}
      initial={reduced ? false : { height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0, transition: { duration: reduced ? 0 : 0.2 } }}
      transition={{ duration: reduced ? 0 : 0.24, ease: [0.32, 0.08, 0.24, 1] }}
      onAnimationComplete={() => {
        const active = document.activeElement;
        if (present && active instanceof HTMLElement && body.current?.contains(active)) revealPageFocus(active);
      }}
    >
      {children}
    </motion.div>
  );
}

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

export const ContainerResources = memo(function ContainerResources({ compact = false, appUrn }: { compact?: boolean; appUrn?: string }) {
  const telemetry = useContainerTelemetry();
  const apps = useQuery(getInstalledAppsOptions());
  const { user } = useAppContext();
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
    <OrbisMotionConfig>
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
            <Select
              value={filter}
              onValueChange={(value) => {
                changeFilter(containerHealthFilter(value));
              }}
            >
              <SelectTrigger fitContent className="container-health-select" value={filter} aria-label="Container status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All containers</SelectItem>
                <SelectItem value="attention">Needs attention</SelectItem>
                <SelectItem value="running">Running</SelectItem>
                <SelectItem value="stopped">Stopped</SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}
        {compact ? null : (
          <details className="container-resources-note">
            <summary>
              <DisclosureIndicator size={16} />
              About these readings
            </summary>
            <p>
              CPU: 100% is one logical processor. Memory excludes reclaimable file cache. Host process and container readings overlap; this list
              covers Docker containers only.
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
          <Accordion.Root type="multiple" value={expanded} onValueChange={setExpanded} asChild>
            <ol part="list" className="container-resource-list" ref={list} {...ranking.interaction}>
              {visible.map((item) => {
                const label = labelFor(item);
                const health = appDockerHealth([item]);
                const cpu =
                  item.cpuPercent === null
                    ? item.state === 'running'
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
                          <span part="status" data-status={containerStatus[health.state]} className="docker-health" data-health={health.state}>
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
                return compact ? (
                  <li key={item.id} part="list.item" data-status={containerStatus[health.state]} data-container={item.name}>
                    {reading}
                  </li>
                ) : (
                  <Accordion.Item key={item.id} value={item.id} asChild>
                    <li part="list.item" data-status={containerStatus[health.state]} className="container-resource-entry" data-container={item.name}>
                      <Accordion.Header className="container-resource-row-heading" aria-label={label}>
                        <Accordion.Trigger className="container-resource-toggle">
                          {reading}
                          <DisclosureIndicator />
                          <span className="visually-hidden">Container details</span>
                        </Accordion.Trigger>
                      </Accordion.Header>
                      <AnimatePresence initial={false}>
                        {expanded.includes(item.id) ? (
                          <Accordion.Content key={item.id} className="container-resource-expanded" forceMount>
                            <ResourceDetailsMotion>
                              <div className="container-resource-detail-body">
                                <p>{containerHealthReason(item)}</p>
                                {item.readiness?.lastCheckAt ? (
                                  <p>
                                    Last healthcheck:{' '}
                                    <time dateTime={item.readiness.lastCheckAt}>{new Date(item.readiness.lastCheckAt).toLocaleTimeString()}</time>
                                  </p>
                                ) : null}
                                <dl part="facts">
                                  <div>
                                    <dt part="facts.name">State</dt>
                                    <dd part="facts.value">{item.state}</dd>
                                  </div>
                                  <div>
                                    <dt part="facts.name">Healthcheck</dt>
                                    <dd part="facts.value">{item.health === 'not-configured' ? 'Not configured' : health.label}</dd>
                                  </div>
                                  <div>
                                    <dt part="facts.name">Memory limit</dt>
                                    <dd part="facts.value">{formatBytes(item.memoryLimitBytes)}</dd>
                                  </div>
                                  <div>
                                    <dt part="facts.name">Network received / sent</dt>
                                    <dd part="facts.value">
                                      {formatBytes(item.receivedBytes)} / {formatBytes(item.transmittedBytes)}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt part="facts.name">Disk read / written</dt>
                                    <dd part="facts.value">
                                      {formatBytes(item.blockReadBytes)} / {formatBytes(item.blockWriteBytes)}
                                    </dd>
                                  </div>
                                </dl>
                                {canOpen || canRestart ? (
                                  <div className="container-resource-actions">
                                    {canOpen ? (
                                      <Link
                                        part="button"
                                        className="container-resource-action"
                                        to={`/apps/${encodeURIComponent(urn.split(':')[1] ?? '')}/${encodeURIComponent(urn.split(':')[0] ?? '')}`}
                                      >
                                        Open application
                                      </Link>
                                    ) : null}
                                    {canOpen && needsAttention ? (
                                      <Link
                                        part="button"
                                        className="container-resource-action"
                                        to={`/apps/${encodeURIComponent(urn.split(':')[1] ?? '')}/${encodeURIComponent(urn.split(':')[0] ?? '')}?tab=logs`}
                                      >
                                        <IconFileText part="button.icon" size={17} aria-hidden="true" />
                                        <span part="button.label" className="orbis-control-label">
                                          View logs
                                        </span>
                                      </Link>
                                    ) : null}
                                    {canRestart ? (
                                      <button
                                        part="button"
                                        type="button"
                                        className="container-resource-action"
                                        onClick={(event) => {
                                          restartAnchor.current = event.currentTarget;
                                          setRestartReview({ urn, point: confirmationPointer(event, event.currentTarget), open: true });
                                        }}
                                      >
                                        <IconRefresh part="button.icon" size={17} aria-hidden="true" />
                                        <span part="button.label" className="orbis-control-label">
                                          Restart app
                                        </span>
                                      </button>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            </ResourceDetailsMotion>
                          </Accordion.Content>
                        ) : null}
                      </AnimatePresence>
                    </li>
                  </Accordion.Item>
                );
              })}
            </ol>
          </Accordion.Root>
        </ContainerResourceFocus>
        {!compact && ordered.length > visible.length ? (
          <button part="button" type="button" className="container-retry" onClick={() => setLimit((value) => value + 12)}>
            Show 12 more · {ordered.length - visible.length} remaining
          </button>
        ) : null}
        {restartApp ? (
          <AppLifecycleDialog
            action="restart"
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
    </OrbisMotionConfig>
  );
});
