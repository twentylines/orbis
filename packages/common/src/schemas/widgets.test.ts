import { describe, expect, it } from 'bun:test';
import { checkFolder } from './theme/check.js';
import { lists, shellLists, widgetData } from './theme/registry.js';
import { referenceText } from './theme/reference.js';
import { sourcesFor, widgetSources } from './widgets.js';

const widget = (manifest: object, template = '<p>{own.price}</p>', css?: string) =>
  checkFolder(
    new Map(
      Object.entries({
        'widget.json': JSON.stringify({ api: 1, id: 'rate', name: 'Rate', version: '1.0.0', sizes: ['small'], ...manifest }),
        'template.html': template,
        ...(css ? { 'widget.css': css } : {}),
      }).map(([name, text]) => [name, new TextEncoder().encode(text)]),
    ),
  );
const source = { address: 'https://api.example.com/rate', every: 300, values: { price: { type: 'number', from: 'data.price' } } };
const problems = (manifest: object, template?: string) => widget(manifest, template).messages.map(({ message }) => message);

describe('the sources of widgets', () => {
  it('cover every name of the contract exactly once', () => {
    const offered = Object.values(widgetSources).flatMap(({ names }) => [...names]);
    const contract = [...widgetData, ...Object.keys(lists).filter((name) => !(shellLists as readonly string[]).includes(name))];
    expect([...offered].sort()).toEqual(contract.sort() as typeof offered);
    expect(sourcesFor(['cpu.percent', 'disks', 'memory.used'])).toEqual(['system', 'disks']);
  });
});

describe('widget.json', () => {
  it('reads a source of its own with typed names', () => {
    const items = { from: 'data.items', fields: { title: { type: 'text', from: 'name' } } };
    const checked = widget(
      { data: ['cpu.percent', 'tasks'], source: { ...source, lists: { items }, secret: { label: 'API key', header: 'X-Api-Key' } } },
      '<p>{own.price} {cpu.percent}</p><repeat items="own.items">{title}</repeat><repeat items="tasks">{title}</repeat><if data="widget.size" is="bar">x</if>',
    );
    expect(checked.messages).toEqual([]);
    expect(checked.manifest).toMatchObject({ data: ['cpu.percent', 'tasks'], source: { lists: { items: { limit: 50 } } } });
  });

  it('lets a template use only what the widget asks for', () => {
    expect(problems({ data: ['cpu.percent'] }, '{cpu.percent} {memory.percent}')).toEqual(['This widget does not ask for "memory.percent".']);
    expect(problems({}, '<repeat items="disks">{title}</repeat>')[0]).toBe('This widget does not ask for the list "disks".');
    expect(problems({ data: ['windows'] }, 'x')).toEqual(['"windows" is not known in "data".']);
  });

  it.each([
    ['plain http', { ...source, address: 'http://192.168.0.1/' }, 'This address cannot be used.'],
    ['a password in the address', { ...source, address: 'https://a:b@example.com/' }, 'This address cannot be used.'],
    ['another scheme', { ...source, address: 'file:///etc/passwd' }, 'This address cannot be used.'],
    ['two places', { ...source, app: 'jellyfin', path: '/' }, 'A source reads from one place.'],
    ['an app address that leaves the app', { ...source, address: undefined, app: 'jellyfin', path: '//example.com/' }, 'This is not a path.'],
    ['asking all the time', { ...source, every: 1 }, '"every" says how many seconds lie between two readings.'],
    ['a header that redirects the request', { ...source, secret: { label: 'Key', header: 'Host' } }, '"header" is missing or cannot be used.'],
    ['a secret in the folder', { ...source, secret: { label: 'Key', header: 'X-Key', value: 'abc' } }, '"value" is not known in "secret".'],
    ['pictures from outside', { ...source, values: { a: { type: 'image', from: 'a' } } }, '"a" needs a type.'],
    ['prototype tricks', { ...source, values: { a: { type: 'text', from: '__proto__.a' } } }, '"from" is missing or cannot be used.'],
    ['nothing to read', { ...source, values: {} }, 'This source names nothing to read.'],
  ])('refuses %s', (_name, bad, message) => {
    expect(problems({ source: bad }, 'x')).toContain(message);
  });

  it('is explained in the reference', () => {
    const example = referenceText().split('widget.json\n')[1]?.split('\n"data"')[0] ?? '';
    const { messages } = widget({}, '');
    expect(messages).toEqual([]);
    expect(
      checkFolder(
        new Map(
          Object.entries({ 'widget.json': example, 'template.html': '{storage.free}' }).map(([name, text]) => [name, new TextEncoder().encode(text)]),
        ),
      ).messages,
    ).toEqual([]);
  });
});
