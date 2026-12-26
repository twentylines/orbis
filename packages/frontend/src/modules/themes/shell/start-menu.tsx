import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { ActionName, PartName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode, Text } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useTemplateActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { useThemeScope } from '../templates/theme-scope';
import { pressOf, StartItem } from './shell-parts';
import { SearchField, useSearchRows } from './shell-search';
import { FlyoutPlace, StartFolder, StartLevel } from './start-folder';
import { useBarMenu } from './use-bar-menu';

const part = (name: PartName, children: TemplateNode[] = [], more: { action?: ActionName } = {}): TemplateNode => ({
  type: 'part',
  name,
  children,
  ...more,
});
const words = (...text: Text): TemplateNode => ({ type: 'text', text });
const entry = (icon: TemplateNode[], label: TemplateNode, more?: { action: ActionName }) =>
  part('start.item', [...(icon.length ? [part('start.item.icon', icon)] : []), part('start.item.label', [label])], more);
const drawn: TemplateNode = { type: 'element', tag: 'img', src: '{icon}', alt: [], children: [] };
const each = (items: string, children: TemplateNode[]): TemplateNode => ({ type: 'repeat', items, children });

/** For a theme with a start button and no start.html. */
export const defaultStart: readonly TemplateNode[] = [
  part('start.header', [part('account', [part('account.name', [words({ value: 'user.name' })])])]),
  part('start.column', [
    each('pages', [entry([drawn], words({ value: 'title' }))]),
    part('start.separator'),
    part('start.all', [part('start.all.label', [words('All apps')])]),
    entry([], words('Search'), { action: 'search' }),
    entry([], words('Ask Orbis'), { action: 'open-assistant' }),
    part('start.separator'),
    entry([], words('Log out'), { action: 'log-out' }),
  ]),
];

const controls = 'button:not(:disabled), input, a[href]';
const first = `input, ${controls}`;
/** Arrow keys walk through the entries, as in every other menu. */
function walk(event: KeyboardEvent<HTMLElement>) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (!step && !(['Home', 'End'].includes(event.key) && !(event.target instanceof HTMLInputElement))) return;
  const panel = (event.target instanceof Element && event.target.closest('[data-panel]')) || event.currentTarget;
  const all = [...panel.querySelectorAll<HTMLElement>(controls)];
  const at = all.indexOf(document.activeElement as HTMLElement);
  const next = step ? (at + step + all.length) % all.length : event.key === 'Home' ? 0 : all.length - 1;
  event.preventDefault();
  all[next]?.focus();
}

export function StartMenu({
  nodes,
  trigger,
  asset,
  picture,
  close,
}: {
  nodes: readonly TemplateNode[];
  trigger: RefObject<HTMLButtonElement | null>;
  asset: TemplateHost['asset'];
  picture: NonNullable<TemplateHost['picture']>;
  close: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [flyouts, setFlyouts] = useState<HTMLElement | null>(null);
  const all = useRef<HTMLButtonElement>(null);
  const [everything, setEverything] = useState(false);
  const search = useSearchRows();
  const scope = useThemeScope(nodes, { lists: { results: search.rows } });
  const format = useFormat();
  const { press, question } = useTemplateActions();
  const place = useBarMenu(menu, trigger, first, close);

  const done = (run: (() => void) | undefined) =>
    run &&
    (() => {
      close();
      run();
    });
  const host: TemplateHost = {
    asset,
    picture,
    press: (action) => done(press(action)),
    slot: ({ name }) => (name === 'apps' ? <AllApps host={host} /> : name === 'programs' ? <Programs host={host} /> : null),
    part: (node, children) => {
      if (node.name === 'start.item')
        return (
          <StartItem node={node} open={pressOf(node, host)}>
            {children}
          </StartItem>
        );
      if (node.name === 'start.folder') {
        const inside = (flyout: boolean) => node.children.filter((child) => (child.type === 'part' && child.name === 'start.flyout') === flyout);
        return (
          <StartFolder classes={node.classes} words={<TemplateView nodes={inside(false)} host={host} />}>
            <TemplateView nodes={inside(true).flatMap((child) => ('children' in child ? child.children : []))} host={host} />
          </StartFolder>
        );
      }
      if (node.name === 'start.all')
        return (
          <button
            ref={all}
            type="button"
            part="start.all"
            className="shell-control"
            aria-expanded={everything}
            {...own(node.classes)}
            onClick={() => setEverything(!everything)}
          >
            {children}
          </button>
        );
      if (node.name === 'search.field') return <SearchField search={search} classes={node.classes} open={(row) => pressOf({ row }, host)?.()} />;
      return undefined;
    },
  };
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the keys belong to the entries inside. */}
      <div
        ref={menu}
        className="start-menu-place"
        style={place}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            if (everything) {
              setEverything(false);
              all.current?.focus();
              return;
            }
            close();
            trigger.current?.focus();
          } else if (event.key === 'Tab') close();
          else walk(event);
        }}
      >
        <FlyoutPlace value={flyouts}>
          <StartLevel>
            {(level) => (
              <nav part="start.menu" className="start-menu" aria-label="Start" data-panel {...level}>
                <TemplateView nodes={resolveTemplate(nodes, scope, format)} host={host} />
              </nav>
            )}
          </StartLevel>
        </FlyoutPlace>
        <div ref={setFlyouts} className="start-flyouts" />
        {everything ? (
          <nav part="start.menu" className="start-menu start-menu-all" aria-label="All apps" data-panel>
            <div part="start.column">
              <AllApps host={host} />
            </div>
          </nav>
        ) : null}
      </div>
      {question}
    </>
  );
}

const programs: TemplateNode[] = [each('apps', []), each('categories', [])];
/** A folder for every category, then the apps that have none. */
function Programs({ host }: { host: TemplateHost }) {
  const { lists } = useThemeScope(programs);
  const apps = [...(lists.apps ?? [])].sort((left, right) => String(left.title).localeCompare(String(right.title)));
  const line = (row: WidgetRow) => (
    <StartItem
      key={String(row.id)}
      node={{ key: String(row.id), type: 'part', name: 'start.item', classes: [], children: [], row }}
      open={pressOf({ row }, host)}
    >
      <span part="start.item.icon">
        <AppLogo urn={String(row.icon)} size={32} alt="" />
      </span>
      <span part="start.item.label">{row.title}</span>
    </StartItem>
  );
  return (
    <>
      {(lists.categories ?? []).map(({ id, title }) => (
        <StartFolder
          key={String(id)}
          words={
            <>
              <span part="start.folder.icon">{host.picture?.('folder', '', [])}</span>
              <span part="start.folder.label">{title}</span>
            </>
          }
        >
          {apps.filter(({ categoryId }) => `category:${categoryId}` === id).map(line)}
        </StartFolder>
      ))}
      {apps.filter(({ categoryId }) => !categoryId).map(line)}
      {apps.length ? null : <p part="empty">No apps yet.</p>}
    </>
  );
}

const appNames = [each('apps', [])];
function AllApps({ host }: { host: TemplateHost }) {
  const [text, type] = useState('');
  const { lists } = useThemeScope(appNames);
  const wanted = text.trim().toLocaleLowerCase();
  const rows = [...(lists.apps ?? [])]
    .filter(({ title }) => String(title).toLocaleLowerCase().includes(wanted))
    .sort((left, right) => String(left.title).localeCompare(String(right.title)));
  return (
    <div className="start-apps">
      <SearchField search={{ text, type, rows }} label="Search apps" open={(row: WidgetRow) => pressOf({ row }, host)?.()} />
      <div className="start-apps-list">
        {rows.map((row) => (
          <StartItem
            key={String(row.id)}
            node={{ key: String(row.id), type: 'part', name: 'start.item', classes: [], children: [], row }}
            open={pressOf({ row }, host)}
          >
            <span part="start.item.icon">{<AppLogo urn={String(row.icon)} size={32} alt="" />}</span>
            <span part="start.item.label">{row.title}</span>
          </StartItem>
        ))}
        {rows.length ? null : <p part="empty">{wanted ? 'No app has this name.' : 'No apps yet.'}</p>}
      </div>
    </div>
  );
}
