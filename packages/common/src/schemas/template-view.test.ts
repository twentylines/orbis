import { describe, expect, it } from 'bun:test';
import { attentionOf, createFormat, pickedValues, resolveTemplate, type TemplateScope, viewText } from './template-view.js';
import { checkFolder } from './theme/check.js';
import { checkTemplate } from './theme/template.js';
import { sampleScope } from './widget-preview.js';

const format = createFormat({ hour12: false, locale: 'en', timeZone: 'UTC' });
const compile = (template: string, manifest: object = {}) => {
  const checked = checkFolder(
    new Map(
      Object.entries({
        'widget.json': JSON.stringify({ api: 1, id: 'demo', name: 'Demo', version: '1.0.0', sizes: ['bar'], ...manifest }),
        'template.html': template,
      }).map(([name, text]) => [name, new TextEncoder().encode(text)]),
    ),
  );
  expect(checked.messages).toEqual([]);
  const nodes = checked.templates.widget;
  if (!nodes || !checked.manifest || !('sizes' in checked.manifest)) throw new Error('The widget could not be read.');
  return { nodes, manifest: checked.manifest };
};
const system = { data: ['cpu.percent', 'battery.charging', 'disks'] };
const scope = (values: TemplateScope['values'], lists: TemplateScope['lists'] = {}): TemplateScope => ({
  types: {
    values: { 'cpu.percent': 'percent', 'battery.charging': 'flag', 'widget.size': 'text' },
    lists: { disks: { title: 'text', percent: 'percent', free: 'bytes' } },
  },
  values,
  lists,
});
const say = (template: string, values: TemplateScope['values'], lists?: TemplateScope['lists']) =>
  viewText(resolveTemplate(compile(template, system).nodes, scope(values, lists), format));

describe('a template with its values', () => {
  it('never turns an unknown value into a zero', () => {
    expect(say('<p>{cpu.percent}</p><part name="progress" value="{cpu.percent}"></part>', {})).toBe('–\n[bar –]');
    expect(say('<p>{cpu.percent}</p><part name="progress" value="{cpu.percent}"></part>', { 'cpu.percent': 0 })).toBe('0%\n[bar 0%]');
    expect(say('<if data="cpu.percent"><p>known</p></if><if data="cpu.percent" not><p>unknown</p></if>', {})).toBe('unknown');
    expect(say('<if data="cpu.percent" below="50"><p>low</p></if>', {})).toBe('');
  });

  it('lets a bar run while the work goes on and nobody knows how far it is', () => {
    const { nodes } = checkTemplate('<repeat items="apps"><part name="progress" value="{percent}"/></repeat>', 'page.apps');
    const row = (values: Record<string, number | boolean>) =>
      resolveTemplate(
        nodes,
        { types: { values: {}, lists: { apps: { busy: 'flag', percent: 'percent' } } }, values: {}, lists: { apps: [values] } },
        format,
      )[0];
    expect(row({ busy: true })).not.toHaveProperty('percent');
    expect(row({ busy: true, percent: 0 })).toMatchObject({ percent: 0 });
    expect(row({})).toMatchObject({ percent: null });
  });

  it('does not lend a missing field of one entry to another', () => {
    const lists = { disks: [{ title: 'System', percent: 64, free: 2 * 1024 ** 3 }, { title: 'Media' }] };
    expect(say('<repeat items="disks"><p>{title} {percent} {free}</p></repeat>', {}, lists)).toBe('System 64% 2 GB\nMedia – –');
  });

  it('shows what a server sends as text, and nothing it could name by accident', () => {
    const nodes = resolveTemplate(compile('<p>{widget.size}</p>').nodes, scope({ 'widget.size': '<img src=x onerror=alert(1)>' }), format);
    expect(nodes).toEqual([
      { key: '0', type: 'element', tag: 'p', classes: [], children: [{ key: '0', type: 'text', text: '<img src=x onerror=alert(1)>' }] },
    ]);
    expect(resolveTemplate([{ type: 'text', text: [{ value: 'constructor' }] }], scope({}), format)).toEqual([{ key: '0', type: 'text', text: '–' }]);
  });

  it('keeps a bar between nothing and full', () => {
    const [low, high] = [-20, 340].map((percent) =>
      resolveTemplate(compile('<part name="progress" value="{cpu.percent}"></part>', system).nodes, scope({ 'cpu.percent': percent }), format),
    );
    expect(low?.[0]).toMatchObject({ percent: 0 });
    expect(high?.[0]).toMatchObject({ percent: 100 });
  });
});

describe('attention', () => {
  const rules = (attention: object[]) => compile('{cpu.percent}', { ...system, attention }).manifest.attention ?? [];
  const full = rules([
    { level: 'critical', items: 'disks', data: 'percent', above: 97, text: '{title} is {percent} full <now> & here' },
    { level: 'warn', items: 'disks', data: 'percent', above: 90, text: '{title} is {percent} full' },
    { level: 'notice', data: 'cpu.percent', below: 5, not: true, text: 'The processor works: {cpu.percent}' },
  ]);
  const disks = (...percents: number[]) => ({ disks: percents.map((percent, at) => ({ title: `Disk ${at + 1}`, percent })) });

  it('takes the first rule that holds, and any entry of a list', () => {
    expect(attentionOf(full, scope({}, disks(20, 92, 99)), format)).toEqual({ level: 'critical', text: 'Disk 3 is 99% full <now> & here' });
    expect(attentionOf(full, scope({ 'cpu.percent': 50 }, disks(20, 92)), format)).toEqual({ level: 'warn', text: 'Disk 2 is 92% full' });
    expect(attentionOf(full, scope({ 'cpu.percent': 50 }, disks(20)), format)).toEqual({ level: 'notice', text: 'The processor works: 50%' });
    expect(attentionOf(full, scope({ 'cpu.percent': 1 }, disks(20)), format)).toEqual({ level: 'none' });
  });

  it('never makes an alarm out of a value that is not known', () => {
    expect(attentionOf(full, scope({}), format)).toEqual({ level: 'none' });
    expect(attentionOf(rules([{ level: 'critical', data: 'cpu.percent', not: true, text: 'x' }]), scope({}), format)).toEqual({ level: 'none' });
    expect(attentionOf(full, scope({}, { disks: [{ title: 'Unknown' }] }), format)).toEqual({ level: 'none' });
  });
});

describe('the format of a value', () => {
  it.each([
    [1_840_000, 'number', '1.8M'],
    [1_234.567, 'number', '1,234.57'],
    [0, 'bytes', '0 B'],
    [999, 'bytes', '999 B'],
    [1023.9, 'bytes', '1 KB'],
    [999.4 * 1024 ** 3, 'bytes', '999 GB'],
    [1000 * 1024 ** 3, 'bytes', '1 TB'],
    [1100 * 1024 ** 3, 'bytes', '1.1 TB'],
    [1000 * 1024 ** 2, 'rate', '1 GB/s'],
    [6.5 * 1024 ** 3, 'bytes', '6.5 GB'],
    [2 ** 80, 'bytes', '1073741824 PB'],
    [380 * 1024, 'rate', '380 KB/s'],
    [59, 'duration', '59 s'],
    [8100, 'duration', '2 h 15 min'],
    [259_200, 'duration', '3 d'],
    [-5, 'duration', '0 s'],
    [Date.UTC(2026, 11, 25, 9, 5), 'time', '09:05'],
    [true, 'flag', 'Yes'],
    ['error', 'level', 'Problem'],
    ['toString', 'level', 'toString'],
  ] as const)('writes %p as %s', (value, type, text) => {
    const tied = ['bytes', 'rate', 'duration'].includes(type);
    expect(format(value, type)).toBe(tied ? text.replaceAll(' ', '\u00a0') : text);
  });
});

it('made-up values cover every name, so a preview has no gaps', () => {
  const { nodes, manifest } = compile(
    '<if data="widget.size" is="bar">bar</if><p>{own.price} {own.level}</p><repeat items="own.days"><p>{day} {own.price}</p></repeat>',
    {
      source: {
        address: 'https://api.example.com/',
        every: 300,
        values: { price: { type: 'number', from: 'p' }, level: { type: 'level', from: 'l' } },
        lists: { days: { from: 'd', limit: 2, fields: { day: { type: 'date', from: 'day' } } } },
      },
    },
  );
  const text = viewText(resolveTemplate(nodes, sampleScope(manifest, 'bar', Date.UTC(2026, 11, 25)), format));
  expect(text).toBe('bar\n12 Good\nFri, Dec 25 12\nThu, Dec 24 12');
});

describe('blocks', () => {
  const noon = Date.UTC(2026, 11, 25, 12);
  const hour = 3_600_000;
  const types: TemplateScope['types'] = {
    values: { cpu: 'percent', free: 'bytes', left: 'duration', name: 'text', logo: 'image', history: 'series', total: 'bytes' },
    lists: { hours: { at: 'hour', price: 'number', cheap: 'flag' }, apps: { icon: 'image', level: 'level', off: 'flag' } },
  };
  const draw = (template: string, values: TemplateScope['values'], lists: TemplateScope['lists'] = {}) => {
    const { nodes, messages } = checkTemplate(template, 'widget', {
      data: { ...Object.fromEntries(Object.entries(types.values).map(([name, type]) => [name, { type }])), apps: { type: 'number' } },
      lists: Object.fromEntries(Object.entries(types.lists).map(([name, fields]) => [name, { fields }])),
    });
    expect(messages).toEqual([]);
    return resolveTemplate(nodes, { types, values, lists, now: noon + 60_000 }, format);
  };
  const block = (nodes: ReturnType<typeof draw>) => (nodes[0]?.type === 'part' ? { percent: nodes[0].percent, ...nodes[0].block } : undefined);
  const hours = (count: number, first = noon - 11 * hour) =>
    Array.from({ length: count }, (_, at) => ({ at: first + at * hour, price: at === 3 ? 5 : 10 + at }));

  it('splits a value into a large number and its unit', () => {
    const value = (name: string, values: TemplateScope['values']) => block(draw(`<part name="value" value="{${name}}"/>`, values));
    expect(value('free', { free: 1.4 * 1024 ** 4 })).toMatchObject({ number: '1.4', unit: 'TB' });
    expect(value('left', { left: 8100 })).toMatchObject({ number: '2:15', unit: 'h' });
    expect(value('name', { name: 'Two words' })).toEqual({ number: 'Two words' });
    expect(value('cpu', {})).toEqual({ number: '–' });
  });

  it('knows how full something is, or says that nobody does', () => {
    const gauge = (attributes: string, values: TemplateScope['values']) => block(draw(`<part name="gauge" ${attributes}/>`, values));
    expect(gauge('value="{cpu}"', { cpu: 130 })).toMatchObject({ kind: 'ring', percent: 100 });
    expect(gauge('kind="bar" value="{free}" full="{total}"', { free: 1, total: 4 })).toMatchObject({ percent: 25 });
    expect(gauge('value="{cpu}"', {})).toMatchObject({ percent: null, text: 'Not known' });
    expect(gauge('value="{free}" full="{total}"', { free: 1 })).toMatchObject({ percent: null });
  });

  it('takes the most serious tone that holds', () => {
    const tone = (cpu: number) => block(draw('<part name="gauge" value="{cpu}" warning="above 75" error="above 90"/>', { cpu }))?.tone;
    expect([tone(50), tone(80), tone(95)]).toEqual([undefined, 'warning', 'error']);
  });

  it('brings the mark and colour of a provider, and never guesses a logo', () => {
    const icon = (values: TemplateScope['values']) => draw('<part name="icon" icon="{logo}"/>', values);
    expect(block(icon({ logo: 'mark:claude' }))).toMatchObject({ icon: 'mark:claude', tint: 'mark:claude' });
    expect(block(icon({ logo: 'jellyfin:runtipi' }))).toEqual({ percent: undefined, icon: 'app:jellyfin:runtipi' });
    expect(icon({})).toEqual([]);
  });

  it('draws a day as bars, marks this hour and labels round moments', () => {
    const chart = draw(
      '<part name="chart" kind="bars" items="hours" value="{price}" label="{at}" marked="now" success="below 6"/>',
      {},
      { hours: hours(24) },
    );
    const { entries = [], labels, each } = block(chart) ?? {};
    expect(entries.findIndex(({ marked }) => marked)).toBe(11);
    expect(entries[3]).toMatchObject({ tone: 'success', from: 0 });
    expect(entries.at(-1)?.value).toBe(100);
    expect(labels).toEqual(['01:00', '07:00', '13:00', '19:00', '01:00']);
    expect(each).toBeUndefined();
  });

  it('keeps zero in a chart with negative numbers, and holds back without any', () => {
    const chart = (history: number[]) => block(draw('<part name="chart" kind="bars" value="{history}"/>', { history }));
    expect(chart([-10, 30])).toMatchObject({
      from: 25,
      entries: [
        { from: 0, value: 25 },
        { from: 25, value: 75 },
      ],
    });
    expect(chart([0, 0])?.entries?.map(({ value }) => value)).toEqual([0, 0]);
    expect(chart([])).toMatchObject({ entries: [], text: 'Nothing to show yet' });
  });

  it('counts what did not fit and how many entries a list has', () => {
    const lists = { apps: ['a', 'b', 'c'].map((icon) => ({ icon, level: 'warning', off: true })) };
    const icons = draw(
      '<if data="apps" above="2"><part name="icons" kind="grid"><repeat items="apps" limit="2"><part name="icon" icon="{icon}" tone="{level}" off="{off}"/></repeat></part></if>',
      {},
      lists,
    );
    // The last of the two places counts everything that has none.
    expect(block(icons)).toMatchObject({ kind: 'grid', more: 2 });
    expect(icons[0]).toMatchObject({ children: [{ block: { icon: 'app:a', tone: 'warning', off: true } }] });
  });

  it('reads out everything it draws', () => {
    const nodes = draw(
      '<part name="widget.header" icon="processor" detail="{name}">Load</part><part name="value" value="{cpu}" detail="now"/><part name="chart" value="{history}"/>',
      { cpu: 23, name: 'busy', history: [1, 2, 3] },
    );
    expect(viewText(nodes)).toBe('[heading processor] (busy) Load\n[large] 23 % now\n[line chart: 3 values from 1 to 3, last 3]');
  });
});

it('takes the best hour out of a list for one value', () => {
  const lists = { 'own.hours': [{ at: 1000, price: 4 }, { at: 3_601_000, price: 2 }, { at: 7_201_000 }] };
  const pick = (kind: 'lowest' | 'highest' | 'now', field = 'at') =>
    pickedValues({ best: { type: 'hour', list: 'hours', field, pick: kind, by: kind === 'now' ? 'at' : 'price' } }, lists, 3_700_000)['own.best'];
  expect([pick('lowest'), pick('highest'), pick('now', 'price')]).toEqual([3_601_000, 1000, 2]);
  expect(pickedValues({ best: { type: 'hour', list: 'gone', field: 'at', pick: 'lowest', by: 'price' } }, lists, 0)).toEqual({});
});

it('the name of a list is how many entries a search leaves in it', () => {
  const { nodes, messages } = checkTemplate(
    '<p>{tasks} objects</p><if data="tasks" is="0"><p>None</p></if><repeat items="tasks"><p>{title}</p></repeat>',
    'page.tasks',
  );
  expect(messages).toEqual([]);
  const drawn = (text: string) =>
    viewText(
      resolveTemplate(
        nodes,
        {
          types: { values: {}, lists: { tasks: { title: 'text' } } },
          values: {},
          lists: { tasks: [{ title: 'Update Gitea' }, { title: 'Backup' }] },
          page: { found: { tasks: { text } } },
        },
        format,
      ),
    );
  expect(drawn('')).toBe('2 objects\nUpdate Gitea\nBackup');
  expect(drawn('gitea')).toBe('1 objects\nUpdate Gitea');
  expect(drawn('photos')).toBe('0 objects\nNone');
});
