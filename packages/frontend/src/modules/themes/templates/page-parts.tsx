import type { Choice, ViewNode } from '@runtipi/common/schemas/template-view';
import { lists as knownLists, type WindowBar } from '@runtipi/common/schemas/theme/registry';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import * as Tabs from '@radix-ui/react-tabs';
import { createContext, use, useId, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useCluster } from '@/desktop/cluster';
import { usePageFrame } from '@/desktop/page-frame';
import { SheetPages, useSheetPages } from '@/desktop/sheet-pages';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import type { MenuLine } from '../shell/menu-lines';
import { drawBarPart, MenuRow } from '../shell/bar-parts';
import { combineOf, type Combine } from '../shell/icon-selection';
import { statusOf, type Part } from '../shell/shell-parts';
import type { PageControls } from './page-state';
import { categoryName } from './theme-scope';

type Table = Extract<ViewNode, { type: 'table' }>;
type TabRow = Extract<ViewNode, { type: 'tabs' }>;
type Lists = Record<string, WidgetRow[]>;

/** In a window whose frame has this bar, the one of the page stands there. */
export function PageBar({ bar, children }: { bar: WindowBar; children: ReactNode }) {
  const frame = usePageFrame();
  const place = frame?.bars?.[bar];
  const bring = frame?.bringBar;
  useLayoutEffect(() => (place ? bring?.(bar) : undefined), [bar, bring, place]);
  return place ? createPortal(children, place) : children;
}

/** The entry an arrow key goes to, by where the entries stand on the screen. */
export function neighbour(entries: readonly HTMLElement[], from: HTMLElement, key: string): HTMLElement | undefined {
  const at = entries.indexOf(from);
  if (key === 'Home') return entries[0];
  if (key === 'End') return entries.at(-1);
  if (key === 'ArrowLeft') return entries[at - 1];
  if (key === 'ArrowRight') return entries[at + 1];
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return undefined;
  const here = from.getBoundingClientRect();
  const down = key === 'ArrowDown';
  const beyond = (down ? entries.slice(at + 1) : entries.slice(0, Math.max(0, at)).reverse()).map((entry) => ({
    entry,
    box: entry.getBoundingClientRect(),
  }));
  const row = beyond.find(({ box }) => (down ? box.top > here.top : box.top < here.top))?.box.top;
  return beyond
    .filter(({ box }) => box.top === row)
    .sort((left, right) => Math.abs(left.box.left - here.left) - Math.abs(right.box.left - here.left))[0]?.entry;
}

/** One click chooses, two open. A finger opens with the second tap. */
function entryProps(choice: Choice, first: boolean, choose: PageControls['choose'], open: (() => void) | undefined) {
  const take = (how?: Combine) => choose(choice.items, choice.id, how);
  /** Icons in the Recycle Bin can go back together. */
  const several = choice.items === 'bin';
  return {
    'data-choice': choice.id,
    tabIndex: choice.chosen || first ? 0 : -1,
    onClick: (event: MouseEvent<HTMLElement>) => {
      if ((event.target as Element).closest('button, a, input, select')) return;
      if (choice.chosen && (event.nativeEvent as PointerEvent).pointerType === 'touch') open?.();
      take(several ? combineOf(event) : undefined);
    },
    onContextMenu: () => (several && choice.chosen ? undefined : take()),
    onDoubleClick: (event: MouseEvent<HTMLElement>) => {
      if (!(event.target as Element).closest('button, a, input, select')) open?.();
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (several && event.target === event.currentTarget && combineOf(event) === 'toggle' && event.key.toLowerCase() === 'a') {
        const all = [...(event.currentTarget.closest('[data-choices]')?.querySelectorAll<HTMLElement>('[data-choice]') ?? [])];
        choose(
          choice.items,
          choice.id,
          'add',
          all.flatMap(({ dataset }) => dataset.choice ?? []),
        );
        event.preventDefault();
        return;
      }
      if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Enter' && open) open();
      else if (event.key === ' ') take();
      else {
        const entries = [...(event.currentTarget.parentElement?.closest('[data-choices]')?.querySelectorAll<HTMLElement>('[data-choice]') ?? [])];
        const next = neighbour(entries, event.currentTarget, event.key);
        if (!next) return;
        next.focus();
        if (next.dataset.choice) choose(choice.items, next.dataset.choice, several && event.shiftKey ? 'add' : 'only');
      }
      event.preventDefault();
    },
  };
}

function TableView({ node, controls, host }: { node: Table; controls: PageControls; host: TemplateHost }) {
  const { items, columns, sort, rows, selects, action } = node;
  const open = (id: string) => (action ? host.press({ action, target: id }) : undefined);
  const chosen = rows.some(({ choice }) => choice.chosen);
  return (
    <div part="table" className="page-table" {...own(node.classes)}>
      <table role={selects ? 'grid' : undefined}>
        <thead part="table.head">
          <tr>
            {columns.map(({ field, label, number }) => {
              const by = sort?.field === field ? sort : undefined;
              const order = by && (by.down ? 'descending' : 'ascending');
              return (
                <th key={field} scope="col" aria-sort={order}>
                  <button
                    type="button"
                    part="table.sort"
                    data-state={by ? 'active' : undefined}
                    data-sort={by && (by.down ? 'down' : 'up')}
                    data-number={number || undefined}
                    onClick={() => controls.sort(items, { field, down: by ? !by.down : number })}
                  >
                    {label}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody data-choices={selects ? items : undefined}>
          {rows.map(({ row, choice, cells }, at) => (
            <tr
              key={choice.id}
              part="row"
              {...statusOf(row)}
              {...(selects && { 'aria-selected': choice.chosen, ...entryProps(choice, !chosen && !at, controls.choose, open(choice.id)) })}
            >
              {cells.map(({ text, icon }, column) => (
                <td key={columns[column]?.field} part="table.cell" data-number={columns[column]?.number || undefined}>
                  {icon ? (
                    <span part="table.cell.icon" aria-hidden="true">
                      {host.picture?.(icon, '', []) ?? <AppLogo urn={icon} size={16} alt="" />}
                    </span>
                  ) : null}
                  <span part="table.cell.label">{text}</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const holdsOnePage = ([only, ...others]: ViewNode[]): boolean =>
  others.length === 0 && (only?.type === 'module' || (only?.type === 'element' && holdsOnePage(only.children)));

function TabsView({ node, controls, host }: { node: TabRow; controls: PageControls; host: TemplateHost }) {
  const { id, tabs, open, side } = node;
  const panel = useRef<HTMLDivElement>(null);
  // One tab that only holds a whole page of Orbis: the parts of that page are the tabs.
  const sheet = useSheetPages(panel, tabs.length === 1 && holdsOnePage(node.children));
  return (
    <Tabs.Root
      className="page-tabs"
      value={sheet.open ?? String(open)}
      orientation={side ? 'vertical' : 'horizontal'}
      data-side={side}
      {...own(node.classes)}
      onValueChange={(value) => (sheet.pages ? sheet.choose(value) : controls.openTab(id, Number(value)))}
    >
      <Tabs.List part="tab.list" data-side={side}>
        {sheet.pages?.map((name) => (
          <Tabs.Trigger key={name} part="tab" value={name} className="shell-control">
            <span part="tab.label">{name}</span>
          </Tabs.Trigger>
        ))}
        {(sheet.pages ? [] : tabs).map(({ label, icon, absent }, at) => {
          if (absent) return null;
          const address = icon && host.asset(icon);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: The tabs of a template never change their places.
            <Tabs.Trigger key={at} part="tab" value={String(at)} className="shell-control">
              {address ? (
                <span part="tab.icon" aria-hidden="true">
                  <img src={address} alt="" draggable={false} />
                </span>
              ) : null}
              <span part="tab.label">{label}</span>
            </Tabs.Trigger>
          );
        })}
      </Tabs.List>
      <Tabs.Content ref={panel} part="tab.panel" value={sheet.open ?? String(open)}>
        <SheetPages value={sheet.context}>
          <TemplateView nodes={node.children} host={host} />
        </SheetPages>
      </Tabs.Content>
    </Tabs.Root>
  );
}

const textIn = (nodes: readonly ViewNode[]): string =>
  nodes.map((node) => (node.type === 'text' ? node.text : 'children' in node ? textIn(node.children as ViewNode[]) : '')).join('');

function Search({ node, controls }: { node: Part; controls: PageControls }) {
  const { of = '' } = node;
  const words = textIn(node.children).trim();
  return (
    <input
      type="search"
      part="search.field"
      className="shell-field"
      aria-label={words || 'Search'}
      placeholder={words}
      maxLength={100}
      value={controls.state.found?.[of]?.text ?? ''}
      {...own(node.classes)}
      onChange={(event) => controls.find(of, { text: event.target.value })}
    />
  );
}

const sortWords: Record<string, string> = {
  title: 'Name',
  category: 'Category',
  status: 'State',
  cpu: 'Processor',
  memory: 'Memory',
  version: 'Version',
  source: 'Store',
  added: 'Date added',
};
type Option = { value: string; label: string };
function Choices({
  label,
  value,
  options,
  change,
  classes,
}: {
  label: string;
  value: string;
  options: Option[];
  change: (value: string) => void;
  classes: string[];
}) {
  return (
    <div className="page-select" {...own(classes)}>
      <Select value={value} onValueChange={change}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
function ServerChoice({ classes }: { classes: string[] }) {
  const { data, selectedId, select } = useCluster();
  const servers = data?.servers ?? [];
  if (servers.length < 2 || !select) return null;
  return (
    <Choices
      label="Server"
      value={selectedId}
      options={servers.map(({ id, name }) => ({ value: id, label: name }))}
      change={select}
      classes={classes}
    />
  );
}
const all = 'all';
function ListChoice({ node, controls, lists }: { node: Part; controls: PageControls; lists: Lists }) {
  const { t } = useTranslation();
  const { of = '', by, classes } = node;
  if (by === 'sort') {
    const fields = Object.keys(knownLists[of as keyof typeof knownLists]?.fields ?? {}).filter((field) => Object.hasOwn(sortWords, field));
    return (
      <Choices
        label="Sort by"
        value={controls.state.sorted?.[of]?.field ?? 'title'}
        options={fields.map((field) => ({ value: field, label: sortWords[field] ?? field }))}
        change={(field) => controls.sort(of, { field, down: ['cpu', 'memory', 'added'].includes(field) })}
        classes={classes}
      />
    );
  }
  const found = new Map(
    (lists[of] ?? []).flatMap(({ categoryId }) =>
      typeof categoryId === 'string' ? categoryId.split(' ').map((id): [string, string] => [id, categoryName(id, t)]) : [],
    ),
  );
  const options = [...found].map(([value, label]) => ({ value, label })).sort((left, right) => left.label.localeCompare(right.label));
  return (
    <Choices
      label="Category"
      value={controls.state.found?.[of]?.category || all}
      options={[{ value: all, label: 'All' }, ...options]}
      change={(value) => controls.find(of, { category: value === all ? '' : value })}
      classes={classes}
    />
  );
}

const FoldContext = createContext<{ id: string; folded: boolean; toggle: () => void } | null>(null);
function SideTitle({ classes, children }: { classes: string[]; children: ReactNode }) {
  const fold = use(FoldContext);
  if (!fold)
    return (
      <div part="side.group.title" {...own(classes)}>
        {children}
      </div>
    );
  return (
    <button
      type="button"
      part="side.group.title"
      className="shell-control"
      aria-expanded={!fold.folded}
      aria-controls={fold.id}
      {...own(classes)}
      onClick={fold.toggle}
    >
      {children}
    </button>
  );
}
function SideBody({ classes, children }: { classes: string[]; children: ReactNode }) {
  const fold = use(FoldContext);
  return (
    <div part="side.group.body" id={fold?.id} hidden={fold?.folded} {...own(classes)}>
      {children}
    </div>
  );
}
function SideGroup({ node, controls, children }: { node: Part; controls: PageControls; children: ReactNode }) {
  const id = useId();
  const { folds } = node;
  const folded = folds !== undefined && controls.folded.includes(folds);
  return (
    <div part="side.group" data-folded={folded || undefined} {...own(node.classes)}>
      <FoldContext value={folds === undefined ? null : { id, folded, toggle: () => controls.toggleFold(folds) }}>{children}</FoldContext>
    </div>
  );
}

/** An entry can grow when it is chosen. Only its own list may move for that, never the window or the desktop. */
function reveal(entry: HTMLElement) {
  for (let list = entry.parentElement; list; list = list.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(list).overflowY)) continue;
    const [here, there] = [entry.getBoundingClientRect(), list.getBoundingClientRect()];
    const above = here.top - there.top;
    list.scrollTop += above < 0 ? above : Math.min(above, Math.max(0, here.bottom - there.bottom));
    return;
  }
}

function ListEntry({ node, controls, line, children }: { node: Part; controls: PageControls; line: MenuLine | null; children: ReactNode }) {
  const place = useRef<HTMLDivElement>(null);
  const shared = { part: 'list.item', ...statusOf(node.row), ...own(node.classes) };
  const { choice } = node;
  const chosen = choice?.chosen;
  const before = useRef(chosen);
  useLayoutEffect(() => {
    if (chosen && !before.current && place.current) reveal(place.current);
    before.current = chosen;
  }, [chosen]);
  if (choice)
    return (
      // biome-ignore lint/a11y/useSemanticElements: An entry can hold buttons, which a list box or a button could not.
      <div ref={place} role="listitem" aria-current={choice.chosen} {...shared} {...entryProps(choice, false, controls.choose, line?.run)}>
        {children}
      </div>
    );
  if (!node.press) return <div {...shared}>{children}</div>;
  return line?.run || line?.grey ? (
    <button type="button" className="shell-control" disabled={!line.run} {...shared} onClick={() => line.run?.()}>
      {children}
    </button>
  ) : null;
}

/** Draws what only the page of a theme has. `lineOf` says what a control does here and now. */
export function pageHost(
  base: Omit<TemplateHost, 'part' | 'page'>,
  controls: PageControls,
  lists: Lists,
  lineOf: (node: Part) => MenuLine | null,
  more: { slot: ReactNode; inMenu: ReactNode },
): TemplateHost {
  const host: TemplateHost = {
    ...base,
    slot: () => more.slot,
    page: (node) => {
      if (node.type === 'table') return <TableView node={node} controls={controls} host={host} />;
      if (node.type === 'tabs') return <TabsView node={node} controls={controls} host={host} />;
      return (
        // biome-ignore lint/a11y/useSemanticElements: The theme decides which elements stand in it.
        <div role="list" data-choices={node.items} {...own(node.classes)}>
          <TemplateView nodes={node.children} host={host} />
        </div>
      );
    },
    part: (node, children) => {
      if (controls.hidden.includes(node.name)) return null;
      switch (node.name) {
        case 'window.menubar':
          return (
            <PageBar bar="menubar">
              <div part="window.menubar" {...own(node.classes)}>
                <MenuRow>{children}</MenuRow>
              </div>
            </PageBar>
          );
        case 'window.toolbar':
          return (
            <PageBar bar="toolbar">
              <div part="window.toolbar" role="toolbar" aria-label="Page tools" {...own(node.classes)}>
                {children}
              </div>
            </PageBar>
          );
        case 'window.status':
          return (
            <PageBar bar="status">
              <div part="window.status" {...own(node.classes)}>
                {children}
              </div>
            </PageBar>
          );
        case 'menubar.item':
        case 'toolbar.button':
          return drawBarPart(node, { ...host, slot: () => more.inMenu }, lineOf);
        case 'side.link': {
          const line = lineOf(node);
          return line?.run || line?.grey ? (
            <button type="button" part="side.link" className="shell-control" disabled={!line.run} {...own(node.classes)} onClick={() => line.run?.()}>
              {children}
            </button>
          ) : null;
        }
        case 'side.group':
          return (
            <SideGroup node={node} controls={controls}>
              {children}
            </SideGroup>
          );
        case 'side.group.title':
          return <SideTitle classes={node.classes}>{children}</SideTitle>;
        case 'side.group.body':
          return <SideBody classes={node.classes}>{children}</SideBody>;
        case 'list.item':
          return (
            <ListEntry node={node} controls={controls} line={node.press ? lineOf(node) : null}>
              {children}
            </ListEntry>
          );
        case 'checkbox': {
          const line = lineOf(node);
          return line?.run ? (
            <label className="page-check" {...own(node.classes)}>
              <input type="checkbox" part="checkbox" className="form-check-input" checked={line.ticked ?? false} onChange={() => line.run?.()} />
              <span>{children}</span>
            </label>
          ) : null;
        }
        case 'search.field':
          return <Search node={node} controls={controls} />;
        case 'select':
          return node.by === 'server' ? <ServerChoice classes={node.classes} /> : <ListChoice node={node} controls={controls} lists={lists} />;
        default:
          return undefined;
      }
    },
  };
  return host;
}
