import { describe, expect, it } from 'bun:test';
import { createFormat, resolveTemplate, viewText } from '../template-view.js';
import { readAnswerView } from './answer-view.js';
import { widgetGuide } from './widget-guide.js';
import { checkTemplate } from './template.js';

const template = `<part name="widget.header" icon="disk">Disk</part>
<part name="value" value="{own.free}" detail="free of {storage.total}"/>
<repeat items="own.apps"><part name="group" kind="apart"><part name="name">{title}</part><part name="value" value="{used}"/>
<part name="button" action="reply" target="Clean up {title}">Clean up</part></part></repeat>`;
const data = {
  free: 5e9,
  apps: [
    { title: 'Immich', used: 2e9 },
    { title: 'Jellyfin', used: 1e9 },
  ],
};
const types = { free: 'bytes', 'apps.used': 'bytes' };
const problems = (source: Parameters<typeof readAnswerView>[0]) => {
  const { view, messages } = readAnswerView(source);
  expect(view).toBeNull();
  return messages.map(({ message }) => message);
};

describe('what the assistant draws', () => {
  it('shows its own numbers beside the live ones of the server, and its buttons answer', () => {
    const { view, messages } = readAnswerView({ icon: 'disk', template, data, types });
    expect(messages).toEqual([]);
    if (!view) throw new Error('no view');
    expect(view.data).toEqual(['storage.total']);
    expect(view.types.lists).toEqual({ 'own.apps': { title: 'text', used: 'bytes' } });
    const nodes = resolveTemplate(
      view.nodes,
      { types: view.types, lists: view.lists, values: { ...view.values, 'storage.total': 9e9 } },
      createFormat({ locale: 'en' } as never),
    );
    expect(viewText(nodes)).toContain('Immich');
    expect(JSON.stringify(nodes)).toContain('{"action":"reply","target":"Clean up Jellyfin"}');
  });

  it('is only allowed to answer in a conversation', () => {
    const { messages } = checkTemplate('<part name="button" action="reply" target="Hi">Hi</part>', 'widget');
    expect(messages[0]?.message).toContain('reply');
  });

  it('runs no code and loads nothing', () => {
    expect(problems({ template: '<script>alert(1)</script>' })[0]).toBeTruthy();
    expect(problems({ template: '<img src="https://example.com/a.png" alt="">' })[0]).toBeTruthy();
    expect(problems({ template, data: { icon: 'https://example.com/a.png' } })).toEqual(['"icon" is not the id of an app or an icon.']);
    expect(problems({ template: '<p onclick="alert(1)">x</p>' })[0]).toBeTruthy();
  });

  it('says what is wrong with the data', () => {
    expect(problems({ template, data: [1] })).toEqual(['"data" is not an object.']);
    expect(problems({ template, data: { free: { nested: 1 } } })).toEqual(['"free" cannot be shown.']);
    expect(problems({ template, data: { list: [{ a: 1 }, { a: 'x' }] } })).toEqual(['"list.a" is not of the same kind in every entry.']);
    expect(problems({ template, data: { free: 'much' }, types: { free: 'bytes' } })).toEqual(['"free" cannot be shown as bytes.']);
    expect(problems({ template, data: { __proto__x: 1 } })).toEqual(['"__proto__x" cannot be a name.']);
    expect(problems({ template: '<p>{own.missing}</p>', data })[0]).toContain('own.missing');
    expect(problems({ icon: 'nothing', template, data })).toEqual(['There is no icon called "nothing".']);
  });
});

it('accepts the complete show_view example from the answer guide', () => {
  const example = JSON.parse(widgetGuide('answer').split('Example arguments for show_view\n')[1] ?? '');
  const { view, messages } = readAnswerView(example);
  expect(messages).toEqual([]);
  expect(view?.data).toEqual(['storage.total']);
  expect(view?.lists['own.apps']).toHaveLength(2);
  expect(view?.types.lists['own.apps']?.used).toBe('bytes');
});
