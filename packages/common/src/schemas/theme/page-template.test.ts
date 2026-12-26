import { describe, expect, it } from 'bun:test';
import { createFormat, openTabs, resolveTemplate, viewText, type PageState, type TemplateScope } from '../template-view.js';
import { data, lists } from './registry.js';
import { checkTemplate } from './template.js';

const check = (source: string, name: Parameters<typeof checkTemplate>[1] = 'page.monitor') => checkTemplate(source, name);
const errors = (source: string, name?: Parameters<typeof checkTemplate>[1]) =>
  check(source, name)
    .messages.filter(({ level }) => level === 'error')
    .map(({ message }) => message);

const scope = (page: PageState = {}): TemplateScope => ({
  types: {
    values: Object.fromEntries(Object.entries(data).map(([name, { type }]) => [name, type])),
    lists: Object.fromEntries(Object.entries(lists).map(([name, { fields }]) => [name, fields])),
  },
  values: { 'memory.used': 946_862_080, 'uptime.seconds': 273_906, 'cpu.live': [1, 2, 3] },
  readings: 7,
  lists: {
    running: [
      { id: 'app:b', title: 'Beta', icon: 'b', cpu: 3, memory: 2048, category: 'Media', categoryId: 'media' },
      { id: 'app:a', title: 'alpha', icon: 'a', cpu: 11, memory: 1024, category: 'Data', categoryId: 'data' },
      { id: 'app:c', title: 'Çelik', icon: 'c', memory: 4096, category: 'Media', categoryId: 'media' },
    ],
  },
  page,
});
const draw = (source: string, page?: PageState) => {
  const { nodes, messages } = check(source);
  expect(messages.filter(({ level }) => level === 'error')).toEqual([]);
  return resolveTemplate(nodes, scope(page), createFormat({ hour12: false, locale: 'en-GB' }));
};
const table =
  '<table items="running" sort="cpu" order="down" selects="first" action="open-app"><column field="title" label="Task" icon="{icon}"/><column field="cpu" label="CPU" as="digits"/></table>';

describe('page templates', () => {
  it('refuses controls that do nothing', () => {
    for (const dummy of [
      '<part name="button">New</part>',
      '<part name="toolbar.button">New</part>',
      '<part name="menubar.item">File</part>',
      '<part name="menubar.item">File<part name="menu"><part name="menu.item">New</part></part></part>',
      '<part name="side.link">New</part>',
      '<part name="checkbox">New</part>',
    ])
      expect(errors(dummy), dummy).toHaveLength(1);
    expect(errors('<part name="menubar.item">File<part name="menu"><part name="menu.item" action="search">Run</part></part></part>')).toEqual([]);
    expect(errors('<part name="checkbox" action="power">Off</part>')).toEqual(['A tick box cannot do "power".']);
    expect(errors('<part name="search.field"/>')).toHaveLength(1);
    expect(errors('<part name="select" by="category" for="processes"/>')).toEqual(['The entries of "processes" have no category.']);
  });

  it('refuses what cannot work where it stands', () => {
    expect(errors('<tabs><tab label="A"><tabs><tab label="B">x</tab></tabs></tab></tabs>')).toContain(
      'Tabs cannot stand inside other tabs or a list.',
    );
    expect(errors('<tabs><tab label="A" category="store.media">x</tab></tabs>')).toEqual(['This page has no category "store.media".']);
    expect(errors('<tabs><tab label="A" category="monitor.usage">x</tab><tab label="B" category="monitor.usage">y</tab></tabs>')).toEqual([
      'Two tabs stand for "monitor.usage".',
    ]);
    expect(errors('<table items="processes"><column field="icon" label="x"/></table>')).toHaveLength(2);
    expect(errors('<table items="processes" action="open-app"><column field="title" label="x"/></table>')).toEqual([
      'Nothing can be done with an entry of "processes".',
    ]);
    expect(errors('<chosen items="running">{title}</chosen>')).toEqual(['Nothing here lets somebody choose one of "running".']);
    expect(errors('<tabs><tab label="A">x</tab></tabs>', 'shell')).toContain('<tabs> belongs in the template of a page.');
    expect(errors('<part name="menu.item" action="set-view" target="x">y</part>', 'menu.desktop')).toHaveLength(1);
    expect(errors('{cpu.live}')).toHaveLength(1);
    expect(errors('{cpu.model as clock}')).toEqual(['This value cannot be written as clock.']);
    expect(check('{cpu.cores}', 'widget').messages).toHaveLength(1);
  });

  it('knows the widgets of a desktop', () => {
    const item = (action: string, more = '') => `<part name="menu.item" action="${action}" ${more}>Go</part>`;
    const slot = '<slot name="widgets"/>';
    expect(errors(slot, 'shell')).toEqual(errors('', 'shell'));
    expect(errors(slot + slot, 'shell')).toContain('The slot "widgets" can only be there once, outside of lists and buttons.');
    expect(errors(slot)).toHaveLength(1);
    expect(
      errors(`<if data="widget.sizes" above="1">${item('size-widget', 'target="large"')}</if>${item('refresh-widget')}{widget.title}`, 'menu.widget'),
    ).toEqual([]);
    expect(errors(item('size-widget', 'target="huge"'), 'menu.widget')).toHaveLength(1);
    expect(errors(item('add-widget'), 'menu.desktop')).toEqual([]);
    for (const action of ['remove-widget', 'refresh-widget']) expect(errors(item(action), 'menu.desktop')).toHaveLength(1);
    expect(errors(item('remove-widget'))).toHaveLength(1);
  });

  it('checks the actions that belong to one place', () => {
    const button = (action: string, more = '') => `<part name="button" action="${action}" ${more}>Go</part>`;
    expect(errors(button('check-updates'), 'page.updates')).toEqual([]);
    expect(errors(button('check-updates'), 'page.updates.apps')).toEqual([]);
    expect(errors(button('check-updates'))).toHaveLength(1);
    expect(errors(button('update-all-apps') + button('toggle-sounds'))).toEqual([]);
    expect(errors(button('sort-icons', 'target="name"'), 'menu.desktop')).toEqual([]);
    expect(errors(button('sort-icons', 'target="size"'), 'menu.desktop')).toEqual(['Icons cannot be ordered by "size".']);
    expect(errors(button('sort-icons', 'target="name"'))).toHaveLength(1);
    expect(errors(`<repeat items="tasks">${button('task-details')}</repeat>`)).toEqual([]);
    expect(errors(button('task-details'))).toEqual(['"task-details" needs target="...".']);
    expect(errors(`<repeat items="tasks">${button('task-details', 'target="1"')}</repeat>`)).toHaveLength(1);
    expect(errors('<part name="checkbox" action="toggle-sounds">Sounds</part>')).toEqual([]);
  });

  it('lets the lines of a table be chosen when they open something', () => {
    const { nodes } = check('<table items="running" action="open-app"><column field="title" label="Task"/></table>');
    expect(nodes[0]).toMatchObject({ selects: 'none', action: 'open-app' });
  });

  it('knows a template for every category', () => {
    expect(errors('<module name="settings.customise"/>', 'page.settings.customise')).toEqual([]);
    expect(errors('<module name="store.media"/>', 'page.settings.customise')).toHaveLength(1);
  });

  it('sorts, searches and keeps the choice', () => {
    expect(viewText(draw(table))).toBe('Task | CPU\nalpha | 11\nBeta | 03\nÇelik |');
    expect(viewText(draw(table, { sorted: { running: { field: 'title', down: false } } }))).toBe('Task | CPU\nalpha | 11\nBeta | 03\nÇelik |');
    expect(viewText(draw(table, { found: { running: { text: 'celik' } } }))).toBe('Task | CPU\nÇelik |');
    expect(viewText(draw(table, { found: { running: { category: 'media' } } }))).toBe('Task | CPU\nBeta | 03\nÇelik |');
    const both = `${table}<chosen items="running">Chosen: {title}</chosen>`;
    expect(viewText(draw(both))).toEndWith('Chosen: alpha');
    expect(viewText(draw(both, { chosen: { running: 'app:b' } }))).toEndWith('Chosen: Beta');
    expect(viewText(draw(both, { chosen: { running: 'app:gone' } }))).toEndWith('Chosen: alpha');
  });

  it('lets buttons wait for a choice', () => {
    const [, always] = draw(
      `${table.replace('"first"', '"none"')}<chosen items="running" always><part name="button" action="stop-app">End</part></chosen><chosen items="running">x</chosen><chosen items="running" not>Nothing</chosen>`,
    );
    expect(always).toMatchObject({ name: 'button', press: { action: 'stop-app', waits: true } });
    const chosen = draw(`${table}<chosen items="running" always><part name="button" action="stop-app">End</part></chosen>`)[1];
    expect(chosen).toMatchObject({ press: { action: 'stop-app', target: 'app:a' } });
    expect(chosen).not.toHaveProperty('press.waits');
  });

  it('marks the chosen entry of a list', () => {
    const [list] = draw(
      '<repeat items="running" selects><part name="list.item" action="open-app">{title}<if data="selected"> here</if></part></repeat>',
      { chosen: { running: 'app:c' } },
    );
    expect(list).toMatchObject({
      type: 'choices',
      children: [{ choice: { chosen: false } }, { choice: { chosen: false } }, { choice: { chosen: true } }],
    });
    expect(viewText(list ? [list] : [])).toContain('Çelik here');
  });

  it('leaves out a tab with nothing but modules that are absent', () => {
    const { nodes } = check(
      '<tabs><tab label="Logs"> <div><module name="app.logs"/></div></tab><tab label="Mixed"><module name="app.files"/>and words</tab><tab label="About"><module name="app.about"/></tab></tabs>',
      'page.app',
    );
    const at = (page: PageState) => {
      const [view] = resolveTemplate(nodes, scope(page), createFormat({ hour12: false, locale: 'en-GB' }));
      return view?.type === 'tabs' ? [view.open, view.tabs.map(({ absent }) => Boolean(absent))] : [];
    };
    const absent = new Set(['app.logs', 'app.files']);
    expect(at({})).toEqual([0, [false, false, false]]);
    expect(at({ absent })).toEqual([1, [true, false, false]]);
    expect(at({ absent, tabs: { 0: 2 } })).toEqual([2, [true, false, false]]);
    expect(JSON.stringify(openTabs(nodes, { absent }))).toContain('app.files');
    expect(at({ absent: new Set(['app.logs', 'app.files', 'app.about']) })).toEqual([1, [true, false, true]]);
  });

  it('reads nothing for a closed tab', () => {
    const { nodes } = check(
      `<tabs><tab label="One">${table}</tab><tab label="Two">{memory.used as kilobytes}, {uptime.seconds as clock}</tab></tabs>`,
    );
    expect(JSON.stringify(openTabs(nodes, { tabs: { 0: 1 } }))).not.toContain('"running"');
    expect(JSON.stringify(openTabs(nodes, { tabs: { 0: 9 } }))).toContain('memory.used');
    expect(viewText(resolveTemplate(nodes, scope({ tabs: { 0: 1 } }), createFormat({ hour12: false, locale: 'en-GB' })))).toBe(
      'One [Two]\n924,670 K, 3 days 04:05:06',
    );
  });

  it('moves a live line with every reading', () => {
    expect(draw('<part name="chart" value="{cpu.live}" full="100" step="2"/>')).toMatchObject([{ block: { step: 2, moved: 7 } }]);
  });
});
