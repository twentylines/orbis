import { describe, expect, it } from 'bun:test';
import { checkFolder } from './theme/check.js';
import { lists, shellLists, widgetData } from './theme/registry.js';
import { referenceText } from './theme/reference.js';
import { writtenKey } from './theme/widget-source.js';
import { sourcesFor, widgetSources } from './widgets.js';

const widget = (manifest: object, template = '<p>{own.price}</p>', css?: string) =>
  checkFolder(
    new Map(
      Object.entries({
        'widget.json': JSON.stringify({ api: 1, id: 'rate', name: 'Rate', version: '1.0.0', sizes: ['bar'], ...manifest }),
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
    ['a header that redirects the request', { ...source, secret: { label: 'Key', header: 'Host' } }, '"header" cannot be used.'],
    ['a secret in the folder', { ...source, secret: { label: 'Key', header: 'X-Key', value: 'abc' } }, '"value" is not known in "secret".'],
    ['pictures from outside', { ...source, values: { a: { type: 'image', from: 'a' } } }, '"a" needs a type.'],
    ['prototype tricks', { ...source, values: { a: { type: 'text', from: '__proto__.a' } } }, '"from" is missing or cannot be used.'],
    ['nothing to read', { ...source, values: {} }, 'This source names nothing to read.'],
    [
      'a key in the address',
      { ...source, address: 'https://api.example.com/rate?q=1&apiKey=abc' },
      'The address holds "apiKey", and everybody who gets the files of this widget could read it.',
    ],
    [
      'a key in the path of an app',
      { ...source, address: undefined, app: 'jellyfin', path: '/x?access_token=1' },
      'The address holds "access_token", and everybody who gets the files of this widget could read it.',
    ],
    ['a secret for two places', { ...source, secret: { label: 'Key', header: 'X-Key', query: 'key' } }, 'A secret goes to one place.'],
    ['a secret for no place', { ...source, secret: { label: 'Key' } }, 'A secret goes to one place.'],
    [
      'a secret that the address already answers',
      { ...source, address: 'https://api.example.com/?unit=1', secret: { label: 'Key', query: 'unit' } },
      '"query" cannot be used.',
    ],
    ['a name for a key that logs would not hide', { ...source, secret: { label: 'Key', query: 'x' } }, '"query" cannot be used.'],
  ])('refuses %s', (_name, bad, message) => {
    expect(problems({ source: bad }, 'x')).toContain(message);
  });

  it('takes a key as a named value of the address, and does not mistake ordinary addresses for one', () => {
    const checked = widget({ source: { ...source, secret: { label: 'API key', query: 'appid' } } });
    expect(checked.messages).toEqual([]);
    expect(checked.manifest).toMatchObject({ source: { secret: { label: 'API key', query: 'appid' } } });
    for (const address of [
      'https://api.example.com/v1/forecast?latitude=48.2085&keyword=monkey&hourly=temperature_2m,precipitation',
      'https://api.example.com/items/3f2504e0-4f89-41d3-9a0c-0305e82c3301/author?country_code=at',
    ])
      expect(problems({ source: { ...source, address } })).toEqual([]);
    const hidden = widget({ source: { ...source, address: 'https://api.example.com/bot8412345678:AAE9xk2Pq7Rt5Vw/getMe' } });
    expect(hidden.ok).toBe(true);
    expect(hidden.messages.map(({ message }) => message)).toEqual(['Part of this address looks like a key.']);
  });

  it('finds keys that somebody wrote into an address', () => {
    const text = (address: string) => `{ // mine\n "source": { "address": ${JSON.stringify(address)} }`;
    expect(writtenKey(text('https://api.example.com/?q=1&apiKey=abc'))).toBe('apiKey');
    expect(writtenKey(text('/status?access%5Ftoken=abc'))).toBe('access_token');
    expect(writtenKey(text('https://me:word@example.com/'))).toBe('user name or password');
    expect(writtenKey(text('https://example.com/?q=token&apikey='))).toBeUndefined();
    expect(writtenKey('{"description": "What? key=yes"}')).toBeUndefined();
  });

  it('says which values of the source nothing shows', () => {
    const lists = { items: { from: 'items', fields: { title: { type: 'text', from: 'a' }, mail: { type: 'text', from: 'b' } } } };
    const values = { ...source.values, balance: { type: 'number', from: 'balance' } };
    expect(problems({ source: { ...source, values, lists } }, '{own.price}<repeat items="own.items">{title}</repeat>')).toEqual([
      'Nothing in the widget uses "balance" of its source.',
      'Nothing in the widget uses "items.mail" of its source.',
    ]);
    const attention = [{ level: 'warn', items: 'own.items', data: 'mail', is: 'x', text: '{own.balance}' }];
    expect(problems({ source: { ...source, values, lists }, attention }, '{own.price}<repeat items="own.items">{title}</repeat>')).toEqual([]);
  });

  it.each([
    ['another level', { level: 'red', data: 'cpu.percent', text: 'x' }, '"level" is missing or not known.'],
    ['no words', { level: 'warn', data: 'cpu.percent', above: 1 }, '"text" is missing or longer than 200 characters.'],
    ['a value it did not ask for', { level: 'warn', data: 'memory.percent', above: 1, text: 'x' }, 'This widget does not ask for "memory.percent".'],
    ['a comparison with words', { level: 'warn', data: 'cpu.percent', above: 'much', text: 'x' }, null],
    ['markup in a condition', { level: 'warn', data: 'cpu.percent', is: '1"><part name="button">', text: 'x' }, '"is" cannot be used like this.'],
    ['a list it did not ask for', { level: 'warn', items: 'disks', data: 'percent', above: 1, text: 'x' }, null],
    ['an unknown field', { level: 'warn', data: 'cpu.percent', over: 1, text: 'x' }, '"over" is not known in "attention".'],
  ])('refuses attention with %s', (_name, rule, message) => {
    const checked = widget({ data: ['cpu.percent'], attention: [rule] }, '{cpu.percent}');
    expect(checked.ok).toBe(false);
    if (message) expect(checked.messages.map((entry) => entry.message)).toContain(message);
  });

  it('is explained in the reference', () => {
    const example = referenceText().split('widget.json\n')[1]?.split('\ntemplate.html')[0] ?? '';
    const { messages } = widget({}, '');
    expect(messages).toEqual([]);
    expect(
      checkFolder(
        new Map(
          Object.entries({ 'widget.json': example, 'template.html': referenceText().split('template.html\n')[1]?.split('\n\n')[0] ?? '' }).map(
            ([name, text]) => [name, new TextEncoder().encode(text)],
          ),
        ),
      ).messages,
    ).toEqual([]);
  });
});

describe('the look of a widget', () => {
  const tile = (template: string, manifest: object = {}) =>
    problems({ sizes: ['small'], icon: 'processor', data: ['cpu.percent', 'memory.percent', 'apps', 'disks'], ...manifest }, template);
  const good = '<part name="value" value="{cpu.percent}"/>';

  it('refuses a tile that is only words, and names what is missing', () => {
    expect(tile(good)).toEqual([]);
    expect(tile('<p>{cpu.percent}</p>')).toEqual(['The size small shows only words.']);
    expect(tile(good, { icon: undefined })).toEqual(['"icon" is missing.']);
    expect(tile(`<h2>Load</h2>${good}`)).toEqual(['The size small has a heading of its own.']);
    expect(tile(`${good}<repeat items="disks"><p>{title}</p></repeat>`)).toEqual(['The list "disks" is only words in the size small.']);
    expect(tile(`${good}<repeat items="disks"><part name="gauge" kind="bar" value="{percent}"/></repeat>`)).toEqual([]);
  });

  it('looks at every size on its own', () => {
    const sizes = { sizes: ['bar', 'small', 'medium'] };
    const only = (size: string, inside: string) => `<if data="widget.size" is="${size}">${inside}</if>`;
    expect(tile(only('bar', '{cpu.percent}') + only('small', good) + only('medium', '{cpu.percent}'), sizes)).toEqual([
      'The size medium shows only words.',
    ]);
    expect(tile(only('bar', '{cpu.percent}') + only('bar', good).replace('is="bar"', 'is="bar" not'), sizes)).toEqual([]);
  });

  it('lets a theme choose another form, but never other contents', () => {
    const themed = (inside: string) => `${good}<if data="theme" is="orbis-xp">${inside}</if>`;
    expect(tile(themed('<part name="gauge" kind="bar" value="{cpu.percent}"/>'))).toEqual([]);
    expect(tile(themed('<part name="gauge" kind="bar" value="{memory.percent}"/>'))).toEqual(['Only one theme would show "memory.percent".']);
    expect(tile(themed('<part name="button" action="open-page" target="monitor">Open</part>'))).toEqual(['Only one theme would offer "open-page".']);
  });

  it('counts the entries of a list by its name', () => {
    expect(tile(`${good}<if data="disks" above="1">Several</if>`)).toEqual([]);
    expect(tile(`${good}{updates}`)).toEqual(['This widget does not ask for the list "updates".']);
  });
});
