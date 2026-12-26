import {
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconDots,
  IconDownload,
  IconFile,
  IconFolder,
  IconLink,
  IconList,
  IconSearch,
  IconX,
  IconApps,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { Input } from '@/components/ui/Input';
import type { HistoryFolder, TakenFile } from '../history/history-api';
import { safetyOf } from './lane-model';
import { NotIncluded } from './lane-sheet';
import { dayLabel, longDate, shapeLabel, size, time, whyLabel } from './lane-words';
import type { MemoryLaneController } from './use-memory-lane';
import { OrbisMark } from './lane-shot';

/** "…" for a moment: what is in it, its files, and one app of a whole moment. */
export function MomentMenu({ lane, inside = false }: { lane: MemoryLaneController; inside?: boolean }) {
  const stop = lane.current;
  if (stop.kind !== 'moment') return null;
  const oneApp = lane.source.operator && !lane.scope && stop.shape.whole;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button part="button" type="button" className="ml-ibtn ml-more" aria-label="More for this moment">
          <IconDots size={18} aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="ml-menu" align="end" side="top" sideOffset={8}>
        {inside ? null : (
          <DropdownMenuItem onSelect={() => lane.openInside()}>
            <IconList size={18} aria-hidden="true" />
            What’s in this moment
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => lane.openFiles()}>
          <IconFolder size={18} aria-hidden="true" />
          Browse files
        </DropdownMenuItem>
        {oneApp ? (
          <DropdownMenuItem
            onSelect={() => lane.openPutBack({ moment: stop.moment.id, app: stop.moment.apps.find(({ complete }) => complete)?.urn ?? null })}
          >
            <IconApps size={18} aria-hidden="true" />
            Put back one app…
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MomentActions({ lane, inside = false }: { lane: MemoryLaneController; inside?: boolean }) {
  return (
    <div className="ml-actions">
      <MomentMenu lane={lane} inside={inside} />
      {lane.source.operator ? (
        <Button intent="primary" className="ml-main" aria-haspopup="dialog" onClick={() => lane.openPutBack()}>
          Put back…
        </Button>
      ) : (
        <span className="ml-hint">Read only</span>
      )}
    </div>
  );
}

/** Everything a moment holds, with the sizes the check reports. */
export function MomentContents({ lane, phone }: { lane: MemoryLaneController; phone: boolean }) {
  const stop = lane.current;
  const { source } = lane;
  if (stop.kind !== 'moment') return null;
  const { moment, shape } = stop;
  const check = lane.contents?.check;
  const reason = lane.contents?.reason;
  const parts = new Map(check?.apps.map((part) => [part.urn, part]));
  const shown = lane.scope ? moment.apps.filter(({ urn }) => urn === lane.scope) : moment.apps;
  const incomplete = shown.filter(({ complete }) => !complete);
  const gone = shape.whole && !lane.scope ? (check?.gone ?? []) : [];
  return (
    <section part="lane.panel" className="ml-panel ml-contents" role="dialog" aria-modal="false" aria-labelledby="ml-contents-title" tabIndex={-1}>
      {phone ? <span className="ml-grab" aria-hidden="true" /> : null}
      <header className="ml-panel-head">
        <div>
          <h2 part="lane.panel.title" id="ml-contents-title">
            {longDate(moment.at)}, <span className="ml-num">{time(moment.at)}</span>
          </h2>
          <p>
            {whyLabel(moment, source.appName)} · {lane.scope ? source.appName(lane.scope) : shapeLabel(shape, source.appName)}
          </p>
        </div>
        <button part="button" type="button" className="ml-ibtn" aria-label="Back to the lane" onClick={() => lane.back()}>
          <IconX size={18} aria-hidden="true" />
        </button>
      </header>
      <div part="lane.panel.body" className="ml-panel-body">
        <p className="ml-label">In this moment</p>
        <ul className="ml-items">
          {shape.whole && !lane.scope ? (
            <li className="ml-item">
              <span className="ml-orbis-tile">
                <OrbisMark size={16} />
              </span>
              <span className="ml-item-name">Orbis itself</span>
              <span className="ml-item-sub">Settings, accounts and app setup</span>
              {check ? <span className="ml-item-size ml-num">{check.version}</span> : null}
            </li>
          ) : null}
          {shown.map(({ urn, complete }) => {
            const part = parts.get(urn);
            return (
              <li className="ml-item" key={urn} data-incomplete={complete ? undefined : ''}>
                <img src={source.appIcon(urn)} alt="" width={22} height={22} />
                <span className="ml-item-name">{source.appName(urn)}</span>
                {complete ? (
                  part?.empty ? (
                    <span className="ml-item-size">Empty</span>
                  ) : part ? (
                    <span className="ml-item-size ml-num">{size(part.bytes)}</span>
                  ) : null
                ) : (
                  <span className="ml-item-size ml-amber">
                    <IconAlertTriangle size={14} aria-hidden="true" />
                    Incomplete
                  </span>
                )}
              </li>
            );
          })}
          {lane.scope
            ? null
            : shape.notReached.map((urn) => (
                <li className="ml-item" key={urn} data-ghost="">
                  <span className="ml-ghost" />
                  <span className="ml-item-name">{source.appName(urn)}</span>
                  <span className="ml-item-size">Not reached</span>
                </li>
              ))}
          {gone.map((urn) => (
            <li className="ml-item" key={urn} data-ghost="">
              <span className="ml-ghost" />
              <span className="ml-item-name">{source.appName(urn)}</span>
              <span className="ml-item-size">Added later</span>
            </li>
          ))}
        </ul>
        {incomplete.length ? (
          <p className="ml-note">
            <IconAlertTriangle size={16} aria-hidden="true" />
            <span>
              <b>
                {incomplete.length === 1
                  ? `${source.appName(incomplete[0]?.urn as string)} is incomplete here.`
                  : `${incomplete.length} apps are incomplete here.`}
              </b>{' '}
              Some of its files could not be read. Everything else can go back.
            </span>
          </p>
        ) : shape.cutShort && !lane.scope ? (
          <p className="ml-note">
            <IconAlertTriangle size={16} aria-hidden="true" />
            <span>
              <b>This run was cut short.</b> Only the apps saved here can go back, one at a time.
            </span>
          </p>
        ) : lane.scope ? (
          <p className="ml-kept">
            <IconCheck size={16} aria-hidden="true" />
            <span>Putting {source.appName(lane.scope)} back keeps it as it is now first.</span>
          </p>
        ) : null}
        {reason ? <p className="ml-muted ml-small">Sizes are not shown: {reason}</p> : null}
        {check && safetyOf(check).warning ? <p className="ml-problem ml-no-safety">{safetyOf(check).warning}</p> : null}
        {check ? <NotIncluded notes={safetyOf(check).notes} /> : null}
      </div>
      <footer part="lane.panel.actions" className="ml-panel-foot">
        <MomentActions lane={lane} inside />
      </footer>
    </section>
  );
}

const kindIcon = { folder: IconFolder, file: IconFile, link: IconLink } as const;
const ROOTS: Record<string, string> = { data: 'App data' };
const label = (name: string, depth: number) => (depth === 0 ? (ROOTS[name] ?? name.replace(/^volume\./, '')) : name);

/** The folders of one app in a moment: open them, find a name, take a file or a folder out. */
export function MomentFiles({ lane, phone }: { lane: MemoryLaneController; phone: boolean }) {
  const stop = lane.current;
  const { source } = lane;
  const [path, setPath] = useState<string[]>([]);
  const [find, setFind] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [taking, setTaking] = useState<{ name: string; taken?: TakenFile; controller: AbortController } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const app = lane.filesApp;
  const moment = stop.kind === 'moment' ? stop.moment : null;
  const [shownApp, setShownApp] = useState(app);
  if (shownApp !== app) {
    setShownApp(app);
    setPath([]);
    setPicked(null);
    setFind('');
  }
  const takingRef = useRef(taking);
  takingRef.current = taking;
  useEffect(() => () => takingRef.current?.controller.abort(), []);
  const spot = moment && app ? { moment: moment.id, app, path: path.join('/') } : null;
  const folder = useQuery<HistoryFolder>({
    queryKey: ['history', 'folder', spot?.moment, spot?.app, spot?.path],
    queryFn: ({ signal }) => source.readFolder(spot as NonNullable<typeof spot>, signal),
    enabled: spot !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 5 * 60_000,
    retry: false,
  });
  const items = useMemo(() => {
    const needle = find.trim().toLocaleLowerCase();
    return (folder.data?.items ?? []).filter(({ name }) => !needle || name.toLocaleLowerCase().includes(needle));
  }, [folder.data, find]);
  if (!moment) return null;
  const apps = lane.scope ? moment.apps.filter(({ urn }) => urn === lane.scope) : moment.apps;
  const chosen = picked ? items.find(({ name }) => name === picked) : undefined;
  const target = chosen ? [...path, chosen.name] : path;
  const targetName = chosen ? chosen.name : path.length ? label(path[path.length - 1] as string, path.length - 1) : null;
  const take = async () => {
    if (!app || !target.length || taking) return;
    let credentials: { password: string; totpCode?: string } | undefined;
    if (source.proof.files) {
      const values = form.current ? new FormData(form.current) : null;
      const password = values?.get('password');
      const code = values?.get('totpCode');
      if (typeof password !== 'string' || !password) {
        setAsking(true);
        return;
      }
      credentials = { password, ...(typeof code === 'string' && code ? { totpCode: code } : {}) };
    }
    const controller = new AbortController();
    const name = targetName ?? 'file';
    setProblem(null);
    setDone(null);
    setTaking({ name, controller });
    try {
      await source.takeOut(
        { moment: moment.id, app, path: target.join('/') },
        {
          credentials,
          signal: controller.signal,
          onProgress: (taken) => setTaking((was) => (was?.controller === controller ? { ...was, taken } : was)),
          onError: (message) => setProblem(message),
        },
      );
      setDone(name);
      setAsking(false);
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof Error ? error.message : 'The file could not be taken out. Try again.');
    } finally {
      setTaking((was) => (was?.controller === controller ? null : was));
    }
  };
  const percent = taking?.taken?.percent;
  return (
    <section part="lane.panel" className="ml-panel ml-files" role="dialog" aria-modal="true" aria-labelledby="ml-files-title" tabIndex={-1}>
      {phone ? <span className="ml-grab" aria-hidden="true" /> : null}
      <header className="ml-panel-head">
        <div>
          <h2 part="lane.panel.title" id="ml-files-title">
            Files from {dayLabel(moment.at).replace(/^(Today|Yesterday)$/, (word) => word.toLowerCase())},{' '}
            <span className="ml-num">{time(moment.at)}</span>
          </h2>
        </div>
        <button part="button" type="button" className="ml-ibtn" aria-label="Close files" onClick={() => lane.back()}>
          <IconX size={18} aria-hidden="true" />
        </button>
      </header>
      <div part="lane.panel.body" className="ml-files-body">
        <ul className="ml-files-apps" aria-label="Apps in this moment">
          {apps.map(({ urn, complete }) => (
            <li key={urn}>
              <button type="button" className="ml-files-app" aria-pressed={urn === app} onClick={() => lane.setFilesApp(urn)}>
                <img src={source.appIcon(urn)} alt="" width={20} height={20} />
                <span>{source.appName(urn)}</span>
                {complete ? null : <IconAlertTriangle size={14} className="ml-amber" aria-label="Incomplete" />}
              </button>
            </li>
          ))}
        </ul>
        <div className="ml-files-main">
          <div className="ml-files-bar">
            <nav className="ml-crumbs" aria-label="Folder">
              <button
                type="button"
                onClick={() => {
                  setPath([]);
                  setPicked(null);
                }}
                aria-current={path.length ? undefined : 'page'}
              >
                {app ? <img src={source.appIcon(app)} alt="" width={18} height={18} /> : null}
                <span>{app ? source.appName(app) : ''}</span>
              </button>
              {path.map((part, depth) => (
                <span key={path.slice(0, depth + 1).join('/')} className="ml-crumb">
                  <IconChevronRight size={14} aria-hidden="true" />
                  <button
                    type="button"
                    aria-current={depth === path.length - 1 ? 'page' : undefined}
                    onClick={() => {
                      setPath(path.slice(0, depth + 1));
                      setPicked(null);
                    }}
                  >
                    {label(part, depth)}
                  </button>
                </span>
              ))}
            </nav>
            <label className="ml-find">
              <IconSearch size={16} aria-hidden="true" />
              <input
                type="search"
                placeholder="Find in this folder"
                aria-label="Find in this folder"
                value={find}
                onChange={(event) => setFind(event.target.value)}
              />
            </label>
          </div>
          <div className="ml-file-list" role="listbox" aria-label="Files">
            {folder.isPending ? <p className="ml-muted ml-file-state">Opening…</p> : null}
            {folder.error ? <p className="ml-problem ml-file-state">{folder.error.message}</p> : null}
            {folder.data && !items.length ? (
              <p className="ml-muted ml-file-state">{find ? `Nothing here is called “${find}”.` : 'This folder is empty.'}</p>
            ) : null}
            {items.map((item) => {
              const Icon = kindIcon[item.kind];
              return (
                <button
                  type="button"
                  role="option"
                  key={item.name}
                  className="ml-file"
                  aria-selected={picked === item.name}
                  onClick={() => {
                    if (item.kind === 'folder') {
                      setPath([...path, item.name]);
                      setPicked(null);
                      setFind('');
                    } else setPicked(item.name);
                  }}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span className="ml-file-name">{label(item.name, path.length)}</span>
                  <span className="ml-file-size ml-num">{item.kind === 'folder' ? '' : size(item.size)}</span>
                  {phone ? null : (
                    <span className="ml-file-date">
                      {item.changed > 0 ? (
                        <>
                          {dayLabel(item.changed)} <span className="ml-num">{time(item.changed)}</span>
                        </>
                      ) : null}
                    </span>
                  )}
                </button>
              );
            })}
            {folder.data?.more ? <p className="ml-muted ml-file-state">Only the first 5,000 are shown. Find a name to narrow them down.</p> : null}
          </div>
        </div>
      </div>
      <form
        ref={form}
        className="ml-panel-foot ml-files-foot"
        onSubmit={(event) => {
          event.preventDefault();
          void take();
        }}
      >
        <span className="ml-file-pick" aria-live="polite">
          {taking ? (
            <>
              Preparing {taking.name}
              {percent == null ? '…' : ` · ${percent}%`}
            </>
          ) : problem ? (
            <span className="ml-danger-text">{problem}</span>
          ) : done ? (
            <span>
              <IconCheck size={14} aria-hidden="true" /> {done} is downloading.
            </span>
          ) : chosen ? (
            <>
              {chosen.name} · <span className="ml-num">{size(chosen.size)}</span>
            </>
          ) : path.length ? (
            'This whole folder'
          ) : (
            'Choose a file or open a folder.'
          )}
        </span>
        {asking && source.proof.files ? (
          <span className="ml-proof ml-proof-inline">
            <Input
              name="password"
              aria-label="Your account password"
              placeholder="Your account password"
              type="password"
              autoComplete="current-password"
            />
            {source.proof.code ? (
              <Input name="totpCode" aria-label="Authentication code" placeholder="Code" inputMode="numeric" maxLength={6} />
            ) : null}
          </span>
        ) : null}
        <span className="ml-space" />
        {taking ? (
          <Button type="button" data-cancel onClick={() => taking.controller.abort()}>
            Cancel
          </Button>
        ) : null}
        {source.operator ? (
          <Button type="submit" intent="primary" disabled={!target.length || Boolean(taking)}>
            <IconDownload size={16} aria-hidden="true" />
            {chosen || !path.length ? 'Download' : 'Download folder'}
          </Button>
        ) : null}
      </form>
    </section>
  );
}
