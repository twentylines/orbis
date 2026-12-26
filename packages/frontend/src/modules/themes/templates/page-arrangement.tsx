import { createFormat, openTabs, resolveTemplate, type TemplateScope, type ViewAction, type ViewNode } from '@runtipi/common/schemas/template-view';
import { actions, modules as contract, type ActionName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { QueryErrorResetBoundary } from '@tanstack/react-query';
import type { WidgetRow, WidgetValue } from '@runtipi/common/schemas/widgets';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { useNavigate } from 'react-router';
import { DropdownMenuItem } from '@/components/ui/DropdownMenu/DropdownMenu';
import { usePageFrame } from '@/desktop/page-frame';
import { SectionUnavailable } from '@/desktop/route-loading';
import type { PageArrangement, PageArrangementProps, PageModule } from '@/desktop/page-modules';
import { useDesktopPreferences } from '@/desktop/preferences';
import { wholeModule } from '@/desktop/shown-modules';
import { pageAddress, useTemplateActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import type { MenuLine } from '../shell/menu-lines';
import { usesSlot, type Part } from '../shell/shell-parts';
import { pageHost } from './page-parts';
import { placeName, useWindowNames } from '../workspace/page-names';
import { liveNames, usePageReadings } from './page-readings';
import { usePageState } from './page-state';
import { namesIn } from './template-names';
import { useThemeScope } from './theme-scope';
import './page-arrangement.css';

const noRows: WidgetRow[] = [];
const needsTarget = (action: string) => Boolean(actions[action as ActionName]?.target);
const known = (values: Record<string, WidgetValue | undefined>) =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, WidgetValue] => entry[1] !== undefined));
type Placement = Extract<TemplateNode, { type: 'module' | 'slot' }>;

const placements = (nodes: readonly (TemplateNode | ViewNode)[]): Placement[] =>
  nodes.flatMap((node) => {
    if (node.type === 'module' || node.type === 'slot') return [node];
    if (node.type === 'part' && node.name === 'progress') return [];
    return 'children' in node ? placements(node.children) : [];
  });

export function useFormat() {
  const { timeFormat } = useDesktopPreferences().preferences.appearance;
  return useMemo(() => createFormat({ hour12: timeFormat === '12h' }), [timeFormat]);
}

const covered = (nodes: readonly TemplateNode[]): string[] =>
  nodes.flatMap((node) => ('children' in node ? [...(node.type === 'tab' ? (node.categories ?? []) : []), ...covered(node.children)] : []));
/** What a template opens itself with a button of its own. */
const opensItself = (nodes: readonly TemplateNode[]): string[] =>
  nodes.flatMap((node) => [
    ...(node.type === 'part' && node.action === 'open-page' ? [(node.target ?? []).join('')] : []),
    ...('children' in node ? opensItself(node.children) : []),
  ]);
/** Whether a click on an entry of its list of categories opens that category. */
const opensListed = (nodes: readonly TemplateNode[], listed = false): boolean =>
  nodes.some((node) => {
    const here = listed || ((node.type === 'repeat' || node.type === 'chosen') && node.items === 'categories');
    if (node.type === 'table') return node.items === 'categories' && node.action === 'open-page';
    if (here && node.type === 'part' && node.action === 'open-page' && !node.target) return true;
    return 'children' in node && opensListed(node.children, here);
  });
const listedIds = (nodes: readonly ViewNode[]): string[] =>
  nodes.flatMap((node) => [
    ...(node.type === 'part' ? [String(node.row?.id ?? node.press?.target)] : []),
    ...(node.type === 'table' ? node.rows.map(({ row }) => String(row.id)) : []),
    ...('children' in node ? listedIds(node.children as ViewNode[]) : []),
  ]);
const inWholeBefore = (names: ReadonlySet<string>) => [...names].filter((name) => name.endsWith('.live') || name === 'cores');

/** Turns the checked template of a page, or of one of its categories, into its arrangement. `asset` finds the files of the theme. */
export function createPageArrangement(
  name: string,
  nodes: readonly TemplateNode[],
  asset: TemplateHost['asset'],
  picture?: TemplateHost['picture'],
): PageArrangement {
  const [page = ''] = name.split('.');
  const inside = new Set(placements(nodes).flatMap((node) => (node.type === 'module' && !node.as ? [node.name] : [])));
  // The whole list of the store holds every category of it.
  const catalogue = page === 'store' && name === page && namesIn(nodes).has('catalogue');
  const tabbed = new Set([
    ...covered(nodes),
    ...(catalogue ? Object.keys(contract).filter((entry) => entry.startsWith('store.') && entry !== 'store.themes') : []),
  ]);
  const listsBin = name === 'bin' && namesIn(nodes).has('bin');
  const linked = new Set(opensItself(nodes));
  const lists = opensListed(nodes);
  const lively = inWholeBefore(namesIn(nodes));
  const shows = (id: string) => inside.has(`${page}.${id}`);

  function View({ modules, current, open, about, address, app, actions: here, values, above }: PageArrangementProps) {
    const root = useRef<HTMLDivElement>(null);
    const frame = usePageFrame();
    const place = frame?.place;
    const inUse = frame?.inUse;
    const navigate = useNavigate();
    const addressOf = (target: string) => (address && target.startsWith(`${page}.`) ? address(target.slice(page.length + 1)) : pageAddress(target));
    const controls = usePageState(
      name,
      nodes,
      current,
      addressOf,
      catalogue && current && current !== 'apps' && current !== 'themes' ? current : undefined,
    );
    const { state: chosen, view: chosenView, hidden } = controls;
    const state = useMemo(() => {
      const absent = new Set(modules.flatMap((module) => (module.available ? [] : [`${page}.${module.id}`])));
      return absent.size ? { ...chosen, absent } : chosen;
    }, [chosen, modules]);
    const opened = useMemo(() => openTabs(nodes, state), [nodes, state]);
    const names = useMemo(() => new Set([...namesIn(opened), ...lively]), [opened]);
    const windowNames = useWindowNames();
    const categories = useMemo(
      () =>
        modules
          .filter(({ id, available, disabled }) => available && !disabled && Object.hasOwn(contract, `${page}.${id}`))
          .map(({ id, label, description }) => ({
            id: `category:${page}.${id}`,
            title: placeName(windowNames, `${page}.${id}`, label),
            icon: `${page}.${id}`,
            ...(description && { detail: description }),
          })),
      [modules, windowNames],
    );
    const base = useThemeScope(opened, {
      values: { ...app?.values, ...values, 'page.view': chosenView },
      lists: { categories },
      elsewhere: liveNames,
    });
    const live = usePageReadings(names, base.lists.apps ?? noRows);
    const thrown = listsBin ? (chosen.several?.bin ?? []).filter((id) => base.lists.bin?.some((row) => row.id === id)) : [];
    const scope: TemplateScope = {
      ...base,
      values: { ...base.values, ...known(live.values), ...(listsBin && { 'bin.selected': thrown.length }) },
      lists: { ...base.lists, ...live.lists },
      readings: live.readings,
      page: state,
    };
    const format = useFormat();
    const { press, able, ticked, question } = useTemplateActions();
    const pressHere = ({ action, target: named, waits }: ViewAction) => {
      if (waits && needsTarget(action)) return undefined;
      if (here && Object.hasOwn(here, action)) return here[action];
      const target = named ?? (app && actions[action as ActionName]?.target === 'app' ? `app:${app.urn}` : undefined);
      const category = target?.replace(/^category:/, '');
      if (action === 'open-page' && address && category?.startsWith(`${page}.`)) return () => void navigate(addressOf(category));
      if (action === 'restore-icon' && target && thrown.length > 1 && thrown.includes(target)) return press({ action, target: thrown.join(' ') });
      if (action === 'set-view' && target) return () => controls.setView(target);
      if (action === 'toggle-part' && target) return () => controls.togglePart(target);
      return press({ action, ...(target && { target }) });
    };
    const lineOf = (node: Part): MenuLine | null => {
      if (!node.press) return null;
      const { action, target } = node.press;
      const run = pressHere(node.press);
      if (!run) return able(action) ? { grey: true } : null;
      if (action === 'set-view')
        return { run: node.name === 'checkbox' && chosenView === target ? () => controls.setView('default') : run, ticked: chosenView === target };
      return { run, ticked: action === 'toggle-part' && target ? !hidden.includes(target) : ticked(node.press) };
    };
    const view = resolveTemplate(nodes, scope, format);
    const available = modules.filter((module) => module.available);
    const closed = new Set(placements(opened).flatMap((node) => (node.type === 'module' ? [node.name] : [])));
    const drawn = placements(view);
    const there = new Set([
      ...drawn.flatMap((node) => (node.type === 'module' ? [node.name] : [])),
      ...[...inside].filter((entry) => !closed.has(entry)),
    ]);
    const listed = new Set(lists ? listedIds(view) : []);
    const left = available.filter(
      ({ id }) =>
        !there.has(`${page}.${id}`) &&
        !linked.has(`${page}.${id}`) &&
        !listed.has(`category:${page}.${id}`) &&
        !(catalogue && tabbed.has(`${page}.${id}`)) &&
        !listsBin &&
        (about === undefined || id === about),
    );
    const urgent = left.filter((module) => module.urgent);
    const rest = left.filter((module) => !module.urgent);
    const byName = new Map(available.map((module) => [`${page}.${module.id}`, module]));
    // The theme draws this category itself. What Orbis has beyond that opens as Orbis draws it.
    const openRest =
      open &&
      ((id: string) => {
        if (!tabbed.has(`${page}.${id}`) && about === undefined) return open(id);
        const place = addressOf(`${page}.${id}`);
        void navigate(`${place}${place.includes('?') ? '&' : '?'}${wholeModule}=${id}`);
      });
    const more = <More key="more" page={page} modules={rest} current={current} open={openRest} />;
    const lines =
      openRest &&
      rest.map(({ id, label, disabled }) => (
        <DropdownMenuItem key={id} disabled={disabled} onSelect={() => openRest(id)}>
          <span part="menu.item.label">{placeName(windowNames, `${page}.${id}`, label)}</span>
        </DropdownMenuItem>
      ));
    const hasSlot = usesSlot(nodes, 'more');
    useEffect(() => {
      const holds = root.current?.contains(document.activeElement);
      if (!current || holds || inUse?.() === false) return;
      const target = root.current?.querySelector<HTMLElement>(`section[data-module="${CSS.escape(current)}"]`);
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
    }, [current, inUse]);
    useLayoutEffect(() => {
      if (!place) return;
      place.dataset.drawn = '';
      return () => {
        delete place.dataset.drawn;
      };
    }, [place]);
    const host = pageHost(
      {
        asset,
        picture,
        press: pressHere,
        grey: ({ action }) => able(action),
        module: ({ name, as, classes }) => {
          const module = byName.get(name);
          if (!module) return null;
          return as && open ? (
            <Entry page={page} module={module} view={as} open={open} classes={classes} />
          ) : (
            <Contents page={page} module={module} classes={classes} />
          );
        },
      },
      controls,
      scope.lists,
      lineOf,
      { slot: more, inMenu: lines },
    );
    const contents = (
      <div ref={root} className="page-arrangement" data-page-template={name}>
        {above}
        {urgent.map((module) => (
          <Contents key={module.id} page={page} module={module} />
        ))}
        <TemplateView nodes={view} host={host} />
        {hasSlot ? null : more}
        {question}
      </div>
    );
    return place ? createPortal(contents, place) : contents;
  }
  return { View, shows, covers: (id) => tabbed.has(`${page}.${id}`), ...(picture && { picture }) };
}

function Entry({
  page,
  module,
  view,
  open,
  classes,
}: {
  page: string;
  module: PageModule;
  view: string;
  open: (id: string) => void;
  classes?: string[];
}) {
  const { id, label, description, Icon, disabled } = module;
  const names = useWindowNames();
  return (
    <button type="button" part="category" data-module={id} data-view={view} disabled={disabled} {...own(classes)} onClick={() => open(id)}>
      {Icon ? (
        <span part="category.icon" aria-hidden="true">
          <Icon size={view === 'icon' ? 32 : 20} stroke={1.75} />
        </span>
      ) : null}
      <span className="page-entry-text">
        <strong part="category.label">{placeName(names, `${page}.${id}`, label)}</strong>
        {description ? <small part="category.detail">{description}</small> : null}
      </span>
    </button>
  );
}

function Contents({ page, module, classes }: { page: string; module: PageModule; classes?: string[] }) {
  const title = useId();
  return (
    <section
      part="section"
      data-module={module.id}
      data-page={`${page}.${module.id}`}
      tabIndex={-1}
      {...own(classes)}
      {...(module.headed ? { 'aria-label': module.label } : { 'aria-labelledby': title })}
    >
      {module.headed ? null : (
        <h2 part="section.title" id={title}>
          {module.label}
        </h2>
      )}
      <QueryErrorResetBoundary>
        {({ reset }) => (
          <ErrorBoundary onReset={reset} fallbackRender={({ resetErrorBoundary }) => <SectionUnavailable retry={resetErrorBoundary} />}>
            {module.render()}
          </ErrorBoundary>
        )}
      </QueryErrorResetBoundary>
    </section>
  );
}

/** Whatever a template leaves out stays within reach here. */
function More({ page, modules, current, open }: PageArrangementProps & { page: string }): ReactNode {
  const title = useId();
  if (!modules.length) return null;
  return (
    <section part="section" className="page-more" aria-labelledby={title}>
      <h2 part="section.title" id={title}>
        More
      </h2>
      <div className="page-more-list">
        {modules.map((module) =>
          open && module.id !== current ? (
            <Entry key={module.id} page={page} module={module} view="list" open={open} />
          ) : (
            <Contents key={module.id} page={page} module={module} />
          ),
        )}
      </div>
    </section>
  );
}
