import { describe, expect, it } from 'bun:test';
import { attentionOf, createFormat, resolveTemplate, type TemplateScope, viewText } from './template-view.js';
import { checkFolder } from './theme/check.js';
import { sampleScope } from './widget-preview.js';

const format = createFormat({ hour12: false, locale: 'en', timeZone: 'UTC' });
const compile = (template: string, manifest: object = {}) => {
  const checked = checkFolder(
    new Map(
      Object.entries({
        'widget.json': JSON.stringify({ api: 1, id: 'demo', name: 'Demo', version: '1.0.0', sizes: ['small', 'bar'], ...manifest }),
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

  it('does not lend a missing field of one entry to another', () => {
    const lists = { disks: [{ title: 'System', percent: 64, free: 2 * 1024 ** 3 }, { title: 'Media' }] };
    expect(say('<repeat items="disks"><p>{title} {percent} {free}</p></repeat>', {}, lists)).toBe('System 64% 2.0 GB\nMedia – –');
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
    [1023.9, 'bytes', '1024 B'],
    [6.5 * 1024 ** 3, 'bytes', '6.5 GB'],
    [2 ** 80, 'bytes', '1073741824 PB'],
    [380 * 1024, 'rate', '380 KB/s'],
    [59, 'duration', '59s'],
    [8100, 'duration', '2h 15m'],
    [259_200, 'duration', '3d'],
    [-5, 'duration', '0s'],
    [Date.UTC(2026, 11, 25, 9, 5), 'time', '09:05'],
    [true, 'flag', 'Yes'],
    ['error', 'level', 'Problem'],
    ['toString', 'level', 'toString'],
  ] as const)('writes %p as %s', (value, type, text) => {
    expect(format(value, type)).toBe(text);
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
