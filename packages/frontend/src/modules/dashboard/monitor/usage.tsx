import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import type { HostProcesses } from '@runtipi/common/schemas';
import type { ContainerReading } from '@runtipi/common/schemas/container-telemetry';
import { createSearchMatcher } from '@runtipi/common/search';
import { IconBox, IconTerminal2 } from '@tabler/icons-react';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import type { ResourceMetric } from '@/components/container-resources/container-readings';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { type ConfirmationPoint, confirmationPointer } from '@/components/ui/Dialog/anchor-position';
import { useAppContext } from '@/context/app-context';
import { useCluster } from '@/desktop/cluster';
import { pairedIconUrl, useServerPath } from '@/desktop/cluster-data';
import { containerHealthReason } from '@/desktop/container-health';
import { useContainerTelemetry } from '@/desktop/containers';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { serverAppsQuery } from '@/desktop/paired-apps';
import { useResourceRanking } from '@/desktop/resource-ranking';
import { useWindowVisible } from '@/desktop/window-visibility';
import { readJson } from '@/lib/dashboard-json';
import { AppLifecycleDialog } from '@/modules/app/components/dialogs/app-lifecycle-dialog';
import { size } from './readings';
import { Choices, closeOnEscape, Facts, Meter } from './tiles';
import { byUse, complaint, needsCare, type UsageRow, usageRows } from './usage-rows';

const many = 12;
const share = (value: number | null) => (value === null ? '–' : `${value.toFixed(1)}%`);

/** Rows that changed their place move there. */
function useMoves<T extends HTMLElement>(order: string) {
  const box = useRef<T>(null);
  const places = useRef(new Map<Element, [number, number]>());
  const reduced = useReducedMotion();
  // biome-ignore lint/correctness/useExhaustiveDependencies: The order decides where the rows stand.
  useLayoutEffect(() => {
    const next = new Map<Element, [number, number]>();
    for (const row of box.current?.children ?? []) {
      if (!(row instanceof HTMLElement)) continue;
      const place: [number, number] = [row.offsetLeft, row.offsetTop];
      const before = places.current.get(row);
      next.set(row, place);
      const [x, y] = before ? [before[0] - place[0], before[1] - place[1]] : [0, 0];
      if ((x || y) && !reduced)
        row.animate?.([{ translate: `${x}px ${y}px` }, { translate: '0 0' }], {
          duration: 620,
          easing: getComputedStyle(row).getPropertyValue('--orbis-bounce').trim() || 'ease-out',
        });
    }
    places.current = next;
  }, [order, reduced]);
  return box;
}

function useApps() {
  const { selectedServer } = useCluster();
  const away = selectedServer && !selectedServer.local ? selectedServer : null;
  const visible = useWindowVisible();
  const local = useQuery({ ...getInstalledAppsOptions(), enabled: !away });
  const paired = useQuery({
    ...serverAppsQuery(away ?? { id: '', name: '', url: '', role: 'member', local: true }),
    enabled: visible && away !== null,
  });
  const installed = (away ? paired.data?.installed : local.data?.installed) ?? [];
  return {
    away,
    installed: installed.map(({ app, info }) => ({ urn: info.urn, name: info.name, running: app.status !== 'stopped' && app.status !== 'missing' })),
    logo: (urn: string) => (away ? pairedIconUrl(away, urn) : undefined),
    page: (urn: string) => {
      const [id = '', store = ''] = urn.split(':').map(encodeURIComponent);
      return away ? `/apps/servers/${encodeURIComponent(away.id)}/${store}/${id}` : `/apps/${store}/${id}`;
    },
  };
}

function Row({
  id,
  icon,
  name,
  note,
  cpu,
  memory,
  part,
  open,
  onToggle,
  children,
}: {
  id: string;
  icon: ReactNode;
  name: string;
  note?: string;
  cpu: string;
  memory: string;
  part: number;
  open?: boolean;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const face = (
    <>
      <span className="monitor-row-icon">{icon}</span>
      <strong>
        <span>{name}</span>
        {note ? <small data-high>{note}</small> : null}
      </strong>
      <Meter percent={part * 100} />
      <b>{cpu}</b>
      <small>{memory}</small>
    </>
  );
  return (
    <li className="monitor-use-row" data-id={id} data-open={open || undefined}>
      {onToggle ? (
        <button
          type="button"
          className="monitor-row-face"
          aria-expanded={open}
          aria-label={[name, note, `CPU ${cpu}`, `memory ${memory}`].filter(Boolean).join(', ')}
          onClick={onToggle}
          onKeyDown={closeOnEscape(Boolean(open), onToggle)}
        >
          {face}
        </button>
      ) : (
        <div className="monitor-row-face">{face}</div>
      )}
      {children ? (
        <div className="monitor-more" inert={!open}>
          <div>{children}</div>
        </div>
      ) : null}
    </li>
  );
}

const both = (containers: ContainerReading[], one: 'receivedBytes' | 'blockReadBytes', two: 'transmittedBytes' | 'blockWriteBytes') => {
  const total = (key: typeof one | typeof two) => {
    const known = containers.map((item) => item[key]).filter((value) => value !== null);
    return size(known.length ? known.reduce((sum, value) => sum + value, 0) : null);
  };
  return `${total(one)} / ${total(two)}`;
};

function RowDetails({
  row,
  page,
  logs,
  restart,
}: {
  row: UsageRow;
  page?: string;
  logs?: string;
  restart?: (anchor: HTMLButtonElement, point?: ConfirmationPoint) => void;
}) {
  const limits = row.containers.map(({ memoryLimitBytes }) => memoryLimitBytes).filter((value) => value !== null);
  const ill = row.containers
    .filter((item) => item.state !== 'running' || item.health === 'unhealthy' || item.health === 'starting')
    .filter(({ finished }) => !finished);
  return (
    <div className="monitor-row-details">
      {ill.map((item) => (
        <p key={item.id}>
          {row.containers.length > 1 ? `${item.service ?? item.name}: ` : ''}
          {containerHealthReason(item)}
        </p>
      ))}
      <Facts
        values={[
          ['Memory limit', limits.length ? size(Math.max(...limits)) : 'None'],
          ['Received / sent', both(row.containers, 'receivedBytes', 'transmittedBytes')],
          ['Read / written', both(row.containers, 'blockReadBytes', 'blockWriteBytes')],
        ]}
      />
      {row.containers.length > 1 ? (
        <ul className="monitor-parts">
          {[...row.containers].sort(byUse('cpuPercent')).map((item) => (
            <li key={item.id}>
              <span>{item.displayName ?? item.service ?? item.name}</span>
              <small>{item.state === 'running' ? share(item.cpuPercent) : item.finished ? 'Finished' : 'Stopped'}</small>
              <small>{item.state === 'running' ? size(item.memoryBytes) : ''}</small>
            </li>
          ))}
        </ul>
      ) : null}
      {page ? (
        <div className="monitor-actions">
          {restart ? (
            <button
              type="button"
              className="monitor-act"
              onClick={(event) => restart(event.currentTarget, confirmationPointer(event, event.currentTarget))}
            >
              Restart
            </button>
          ) : (
            <Link className="monitor-act" to={page}>
              App page
            </Link>
          )}
          {restart ? (
            <Link className="monitor-act" data-plain to={page}>
              App page
            </Link>
          ) : null}
          {logs ? (
            <Link className="monitor-act" data-plain to={logs}>
              Logs
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const Trouble = ({ children, busy, retry }: { children: string; busy: boolean; retry: () => void }) => (
  <p className="monitor-box-note" role="alert">
    {children}{' '}
    <button type="button" className="monitor-plain" aria-busy={busy} onClick={retry}>
      Try again
    </button>
  </p>
);

function Containers({ sort, search, setMany }: { sort: ResourceMetric; search: string; setMany: (many: boolean) => void }) {
  const telemetry = useContainerTelemetry();
  const { user } = useAppContext();
  const { away, installed, logo, page } = useApps();
  const [params, setParams] = useSearchParams();
  const care = params.get('health') === 'attention';
  const [open, setOpen] = useState<string | null>(null);
  const [review, setReview] = useState<{ urn: string; name: string; point?: ConfirmationPoint; open: boolean } | null>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const { rows, stopped } = usageRows(telemetry.data?.containers ?? [], installed);
  const count = rows.length + stopped.length;
  useEffect(() => setMany(count > many), [count, setMany]);
  const match = createSearchMatcher(search);
  const found = <T extends { name: string }>(items: T[]) => (search.trim() ? items.filter(({ name }) => match(name) > 0) : items);
  const wanted = found(care ? rows.filter(needsCare) : rows).sort(byUse(sort));
  const strip = useRef<HTMLUListElement | null>(null);
  const ranking = useResourceRanking(wanted, strip);
  const shown = ranking.items;
  const order = shown.map(({ id }) => id).join('\n');
  const list = useMoves<HTMLUListElement>(order);
  const band = useMoves<HTMLDivElement>(order);
  useLayoutEffect(() => {
    strip.current = list.current;
  });
  const most = Math.max(0.01, ...shown.map((row) => row[sort] ?? 0));
  const silent = telemetry.isError || telemetry.data?.available === false;
  const resting = found(stopped);
  const icon = (row: { urn?: string; own?: boolean }, px: number) =>
    row.urn ? (
      <AppLogo urn={row.urn} url={logo(row.urn)} size={px} />
    ) : row.own ? (
      <OrbisLogo size={px} />
    ) : (
      <IconBox size={px - 4} stroke={1.5} aria-hidden="true" />
    );
  const toggle = (id: string) => setOpen((now) => (now === id ? null : id));
  return (
    <>
      {care ? (
        <p className="monitor-box-note">
          {shown.length ? 'Only apps that need attention are shown.' : 'No app needs attention.'}{' '}
          <button
            type="button"
            className="monitor-plain"
            onClick={() => {
              const next = new URLSearchParams(params);
              next.delete('health');
              setParams(next, { replace: true, preventScrollReset: true });
            }}
          >
            Show all
          </button>
        </p>
      ) : null}
      {silent ? (
        <Trouble busy={telemetry.isFetching} retry={() => void telemetry.refetch({ cancelRefetch: false })}>
          Docker does not answer.
        </Trouble>
      ) : null}
      {shown.length ? (
        <div className="monitor-strip" ref={band}>
          {shown.map((row) => (
            <button
              key={row.id}
              type="button"
              tabIndex={-1}
              className="monitor-part"
              aria-hidden="true"
              data-chosen={open === row.id || undefined}
              style={{ flexGrow: Math.max(row[sort] ?? 0, most / 1000) }}
              onClick={() => toggle(row.id)}
            >
              {icon(row, 26)}
            </button>
          ))}
        </div>
      ) : null}
      <ul className="monitor-rows" ref={list} {...ranking.interaction}>
        {shown.map((row) => {
          const known = row.urn !== undefined && installed.some(({ urn }) => urn === row.urn);
          const { urn, name } = row;
          return (
            <Row
              key={row.id}
              id={row.id}
              icon={icon(row, 30)}
              name={name}
              note={complaint(row)}
              cpu={share(row.cpuPercent)}
              memory={size(row.memoryBytes)}
              part={(row[sort] ?? 0) / most}
              open={open === row.id}
              onToggle={() => toggle(row.id)}
            >
              <RowDetails
                row={row}
                page={known && urn ? page(urn) : undefined}
                logs={known && urn && !away ? `${page(urn)}?tab=logs` : undefined}
                restart={
                  known && urn && !away && !silent && user.operator && needsCare(row)
                    ? (button, point) => {
                        anchor.current = button;
                        setReview({ urn, name, point, open: true });
                      }
                    : undefined
                }
              />
            </Row>
          );
        })}
        {resting.length && !care ? (
          <li className="monitor-use-row" data-id="stopped" data-open={open === 'stopped' || undefined}>
            <button
              type="button"
              className="monitor-row-face monitor-row-stopped"
              aria-expanded={open === 'stopped'}
              onClick={() => toggle('stopped')}
            >
              {`${resting.length} stopped`}
            </button>
            <div className="monitor-more" inert={open !== 'stopped'}>
              <div>
                <ul className="monitor-stopped">
                  {resting.map((item) => (
                    <li key={item.id}>
                      {icon(item, 22)}
                      {item.urn && installed.some(({ urn }) => urn === item.urn) ? <Link to={page(item.urn)}>{item.name}</Link> : item.name}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </li>
        ) : null}
      </ul>
      {!shown.length && !care && !silent ? (
        <p className="monitor-box-note">{telemetry.isPending ? 'Reading the containers' : search.trim() ? 'Nothing found.' : 'No app is running.'}</p>
      ) : null}
      {review ? (
        <AppLifecycleDialog
          action="restart"
          anchor={anchor}
          point={review.point}
          info={review}
          isOpen={review.open}
          onClose={() => setReview((now) => now && { ...now, open: false })}
        />
      ) : null}
    </>
  );
}

function Processes({ sort, search, setMany }: { sort: ResourceMetric; search: string; setMany: (many: boolean) => void }) {
  const visible = useWindowVisible();
  const path = useServerPath()('/api/system/host-processes');
  const query = useQuery<HostProcesses>({
    queryKey: ['host-processes', path],
    queryFn: ({ signal }) => readJson(path, signal, 'Unable to read host processes'),
    enabled: visible,
    refetchInterval: ({ state: { data } }) =>
      (data?.available === false && data.reason === 'Collecting process readings.') || (data?.available && data.readable > 0 && data.compared === 0)
        ? 2000
        : 10_000,
    refetchIntervalInBackground: false,
  });
  const ready = query.data?.available ? query.data : null;
  const [compared, setCompared] = useState<typeof ready>(null);
  useEffect(() => {
    if (ready?.compared && ready.byCpu.length) setCompared(ready);
  }, [ready]);
  const rows = (sort === 'cpuPercent' ? (ready?.byCpu.length ? ready : compared)?.byCpu : ready?.byMemory) ?? [];
  const match = createSearchMatcher(search);
  const list = useRef<HTMLUListElement | null>(null);
  const ranking = useResourceRanking(
    rows.filter((row) => !search.trim() || match(row.name, String(row.pid)) > 0).map((row) => ({ ...row, id: String(row.pid) })),
    list,
  );
  const shown = ranking.items;
  const box = useMoves<HTMLUListElement>(shown.map(({ id }) => id).join('\n'));
  useLayoutEffect(() => {
    list.current = box.current;
  });
  useEffect(() => setMany(rows.length > many), [rows.length, setMany]);
  const most = Math.max(0.01, ...shown.map((row) => row[sort] ?? 0));
  return (
    <>
      {query.isError || query.data?.available === false ? (
        <Trouble busy={query.isFetching} retry={() => void query.refetch()}>
          {query.data?.available === false ? query.data.reason : 'The processes could not be read.'}
        </Trouble>
      ) : null}
      <ul className="monitor-rows" ref={box} {...ranking.interaction}>
        {shown.map((row) => (
          <Row
            key={row.id}
            id={row.id}
            icon={<IconTerminal2 size={24} stroke={1.5} aria-hidden="true" />}
            name={row.name}
            cpu={share(row.cpuPercent)}
            memory={size(row.memoryBytes)}
            part={(row[sort] ?? 0) / most}
          />
        ))}
      </ul>
      {shown.length || query.isError ? null : <p className="monitor-box-note">{search.trim() ? 'Nothing found.' : 'Reading the processes'}</p>}
    </>
  );
}

const kinds = [
  ['containers', 'Containers'],
  ['processes', 'Processes'],
] as const;
const sorts = [
  ['cpuPercent', 'CPU'],
  ['memoryBytes', 'Memory'],
] as const;

export function Usage() {
  const { hash } = useLocation();
  const [kind, setKind] = useState<'containers' | 'processes'>(hash === '#processes' ? 'processes' : 'containers');
  const [sort, setSort] = useState<ResourceMetric>('cpuPercent');
  const [search, setSearch] = useState('');
  const [searchable, setSearchable] = useState(false);
  useEffect(() => {
    if (hash === '#processes' || hash === '#containers') setKind(hash.slice(1) as typeof kind);
  }, [hash]);
  const List = kind === 'containers' ? Containers : Processes;
  return (
    <section className="monitor-box monitor-usage" aria-label="Usage">
      <header className="monitor-usage-head">
        <Choices
          small
          label="Show"
          value={kind}
          choices={kinds}
          onChange={(next) => {
            setKind(next);
            setSearch('');
          }}
        />
        {searchable || search ? (
          <input
            type="search"
            className="monitor-search"
            aria-label="Find"
            placeholder="Find"
            value={search}
            maxLength={100}
            onChange={(event) => setSearch(event.target.value)}
          />
        ) : null}
        <Choices small label="Sort by" value={sort} choices={sorts} onChange={setSort} />
      </header>
      <List sort={sort} search={search} setMany={setSearchable} />
      <small className="monitor-usage-foot">100% is one core.</small>
    </section>
  );
}
