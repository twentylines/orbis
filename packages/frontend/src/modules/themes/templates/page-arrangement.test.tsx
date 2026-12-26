import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { modules as contract } from '@runtipi/common/schemas/theme/registry';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PageArrangementsContext, type PageArrangement } from '@/desktop/page-modules';
import { settingsSections, type SettingsSection } from '@/modules/settings/helpers/settings-catalogue';
import { settingsModules, SettingsWorkspace } from '@/modules/settings/pages/settings-workspace';
import { createPageArrangement } from './page-arrangement';

vi.mock('./theme-scope', async () => {
  const { themeTypes } = await vi.importActual<typeof import('./template-names')>('./template-names');
  return { useThemeScope: (_: unknown, { lists }: { lists: object }) => ({ types: themeTypes, values: { 'server.name': serverName }, lists }) };
});
vi.mock('./page-readings', () => ({ liveNames: new Set(), usePageReadings: () => ({ values: {}, lists: {}, readings: 0 }) }));
vi.mock('@/modules/widgets/template-actions', () => ({
  pageAddress: (name: string) => `/${name.replace('.', '?section=')}`,
  useTemplateActions: () => ({ press: () => undefined, able: () => false, question: null }),
}));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let serverName = 'Attic';
const arrange = (template: string, uses = new Map<string, boolean>()) => {
  const { nodes, messages } = checkTemplate(template, 'page.settings', { uses });
  expect(messages).toEqual([]);
  return createPageArrangement('settings', nodes, () => undefined);
};
const panels = Object.fromEntries(settingsSections.map(({ id }) => [id, <input key={id} aria-label={`Draft ${id}`} />])) as Record<
  SettingsSection,
  ReactNode
>;
function Settings({ arrangement }: { arrangement?: PageArrangement }) {
  const [section, setSection] = useState<SettingsSection | null>(null);
  return (
    <PageArrangementsContext.Provider value={arrangement ? { settings: arrangement } : {}}>
      <div className="desktop-window-content">
        <SettingsWorkspace
          current={section ?? 'general'}
          browsing={!section}
          access={{ operator: true, http: true }}
          onBrowse={() => setSection(null)}
          onSection={setSection}
          onSetting={() => undefined}
          panels={panels}
        />
      </div>
    </PageArrangementsContext.Provider>
  );
}
const names = (elements: Iterable<Element>) => [...elements].map((element) => element.getAttribute('data-module'));

test('the modules of Settings carry the names of the contract', () => {
  const page = settingsModules({ operator: true }, panels).map(({ id }) => `settings.${id}`);
  expect(page.sort()).toEqual(
    Object.entries(contract)
      .filter(([, module]) => module.page === 'settings')
      .map(([name]) => name)
      .sort(),
  );
});

test('a template orders, groups and opens modules, and what it leaves out is under More', () => {
  const arrangement = arrange(`
    <p>Settings of {server.name}</p>
    <module name="settings.security" as="icon" class="big"/>
    <module name="settings.about"/>
    <module name="settings.general" as="list"/>`);
  const view = render(<Settings arrangement={arrangement} />, { wrapper: MemoryRouter });
  const root = view.container.querySelector('.page-arrangement') as HTMLElement;
  expect(root.textContent).toContain('Settings of Attic');
  const more = root.querySelector('.page-more') as HTMLElement;
  const outside = [...root.querySelectorAll('[data-module]')].filter((element) => !more.contains(element));
  expect(names(outside)).toEqual(['security', 'about', 'general']);
  expect(outside[0]?.getAttribute('data-own')).toBe('big');
  expect(within(root).getByLabelText('Draft about')).toBeTruthy();
  expect(names(more.querySelectorAll('[data-module]')).sort()).toEqual(
    settingsSections
      .map(({ id }) => id as string)
      .filter((id) => !['security', 'about', 'general', 'time-machine'].includes(id))
      .sort(),
  );
});

test('a page made for a newer Orbis shows everything else, and its other half where a name is missing', () => {
  const template = `
    <part name="lane.map"><p>Map</p></part>
    <if uses="lane.map" not><p>{server.name} without a map</p></if>
    <module name="settings.security"/>`;
  const view = render(<Settings arrangement={arrange(template, new Map([['lane.map', false]]))} />, { wrapper: MemoryRouter });
  const root = view.container.querySelector('.page-arrangement') as HTMLElement;
  expect(root.textContent).toContain('Attic without a map');
  expect(root.textContent).not.toContain('Map');
  expect(root.querySelector('[data-module="security"]')?.closest('.page-more')).toBeNull();
});

test.each([
  ['a list', '<repeat items="categories"><part name="list.item" action="open-page">{title}</part></repeat>'],
  ['a table', '<table items="categories" action="open-page"><column field="title" label="Name"/></table>'],
  [
    'a choice with a button',
    '<repeat items="categories" selects="none"><part name="list.item">{title}</part></repeat><chosen items="categories"><part name="button" action="open-page">Open</part></chosen>',
  ],
])('%s of the categories is not repeated under More, only what it cannot open', (_, template) => {
  const view = render(<Settings arrangement={arrange(template)} />, { wrapper: MemoryRouter });
  expect(names(view.container.querySelectorAll('.page-more [data-module]'))).toEqual([]);
});

test('a list that opens nothing, or not all, leaves the rest under More', () => {
  const offered = settingsSections.filter(({ id }) => id !== 'time-machine');
  const some = render(
    <Settings arrangement={arrange('<repeat items="categories" limit="2"><part name="list.item" action="open-page">{title}</part></repeat>')} />,
    { wrapper: MemoryRouter },
  );
  expect(some.container.querySelectorAll('.page-more [data-module]')).toHaveLength(offered.length - 2);
  some.unmount();
  const none = render(<Settings arrangement={arrange('<repeat items="categories"><p>{title}</p></repeat>')} />, { wrapper: MemoryRouter });
  expect(none.container.querySelectorAll('.page-more [data-module]')).toHaveLength(offered.length);
});

test('a module shown inside the page exists once, one that opens gets the page alone', async () => {
  const arrangement = arrange('<module name="settings.about"/><module name="settings.security" as="card"/><slot name="more"/>');
  const view = render(<Settings arrangement={arrangement} />, { wrapper: MemoryRouter });
  fireEvent.click(view.getByRole('button', { name: /^Security/ }));
  await vi.waitFor(() => expect(view.getByLabelText('Draft security').closest('[hidden]')).toBeNull());
  expect(view.container.querySelector('.settings-index')?.hasAttribute('hidden')).toBe(true);
  expect(view.getAllByLabelText('Draft about')).toHaveLength(1);
});

test('nothing changes without a template', () => {
  const view = render(<Settings />, { wrapper: MemoryRouter });
  expect(view.container.querySelector('.settings-index, [data-module], [data-arranged]')).toBeNull();
  expect(view.getByRole('navigation', { name: 'Settings categories' }).className).toBe('settings-sidebar');
});

test('changing a condition before a group keeps its draft', () => {
  const arrangement = arrange('<if data="server.name"><p>{server.name}</p></if><div><module name="settings.security"/></div>');
  const view = render(<Settings arrangement={arrangement} />, { wrapper: MemoryRouter });
  const draft = view.getByLabelText('Draft security');
  serverName = '';
  view.rerender(<Settings arrangement={arrangement} />);
  serverName = 'Attic';
  expect(view.getByLabelText('Draft security')).toBe(draft);
});

test('opening a category from More mounts only the visible panel', async () => {
  const view = render(<Settings arrangement={arrange('<module name="settings.about"/>')} />, { wrapper: MemoryRouter });
  fireEvent.click(view.getByRole('button', { name: /^Security/ }));
  await vi.waitFor(() => expect(view.container.querySelector('.settings-index')?.hasAttribute('hidden')).toBe(true));
  expect(view.getAllByLabelText('Draft security')).toHaveLength(1);
  expect(view.getByLabelText('Draft security').closest('[hidden]')).toBeNull();
});

test('what a template opens with its own button is not listed again, and a place for the rest may stand in a closed tab', () => {
  const linked = render(<Settings arrangement={arrange('<part name="button" action="open-page" target="settings.logs">Logs</part>')} />, {
    wrapper: MemoryRouter,
  });
  const listed = names(linked.container.querySelectorAll('.page-more [data-module]'));
  expect(listed).toContain('security');
  expect(listed).not.toContain('logs');
  cleanup();
  const tabs = render(
    <Settings arrangement={arrange('<tabs><tab label="One"><p>one</p></tab><tab label="Rest"><slot name="more"/></tab></tabs>')} />,
    { wrapper: MemoryRouter },
  );
  expect(tabs.container.querySelector('.page-more')).toBeNull();
  fireEvent.mouseDown(tabs.getByRole('tab', { name: 'Rest' }), { button: 0 });
  expect(tabs.container.querySelector('.page-more')).toBeTruthy();
});

test('a chosen entry that grows is moved into view in its own list, and nothing around the list moves', () => {
  const arrangement = arrange(
    '<repeat items="categories" selects="none"><part name="list.item">{title}<if data="selected"> and its buttons</if></part></repeat>',
  );
  const view = render(
    <div data-testid="around" style={{ overflowY: 'hidden' }}>
      <div data-testid="list" style={{ overflowY: 'auto' }}>
        <Settings arrangement={arrangement} />
      </div>
    </div>,
    { wrapper: MemoryRouter },
  );
  const [list, around] = [view.getByTestId('list'), view.getByTestId('around')];
  const entry = view.container.querySelectorAll<HTMLElement>('[data-choice]')[2] as HTMLElement;
  const box = (top: number, bottom: number) => () => ({ top, bottom }) as DOMRect;
  list.getBoundingClientRect = box(0, 100);
  entry.getBoundingClientRect = () => (entry.textContent?.includes('buttons') ? box(80, 140)() : box(80, 100)());
  fireEvent.click(entry);
  expect(entry.textContent).toContain('buttons');
  expect(list.scrollTop).toBe(40);
  expect(around.scrollTop).toBe(0);
});
