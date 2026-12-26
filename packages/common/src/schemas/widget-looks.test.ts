import { describe, expect, it } from 'bun:test';
import { checkFolder } from './theme/check.js';
import { widgetExamples } from './theme/widget-examples.js';
import { guideTopics, isGuideTopic, widgetGuide } from './theme/widget-guide.js';
import { orbisLook, type WidgetLook, widgetLooks } from './widget-looks.js';
import { widgetTypes } from './widget-preview.js';

const xp: WidgetLook = { id: 'daymoon', name: 'Orbis XP', text: 11, surface: { light: '#ece9d8', dark: '#ece9d8' } };
const look = (files: Record<string, string>, looks = [xp, orbisLook]) => {
  const { manifest, templates, css, ok, messages } = checkFolder(new Map(Object.entries(files).map(([name, text]) => [name, Buffer.from(text)])));
  if (!manifest || !('sizes' in manifest)) throw new Error(JSON.stringify(messages));
  return { ok, messages, ...widgetLooks({ manifest, nodes: templates.widget ?? [], css, types: widgetTypes(manifest), assets: [] }, looks, 0) };
};
const widget = (template: string, manifest: object = {}, css?: string) =>
  look({
    'widget.json': JSON.stringify({ api: 1, id: 'x', name: 'X', version: '1.0.0', icon: 'disk', sizes: ['small'], ...manifest }),
    'template.html': template,
    ...(css && { 'widget.css': css }),
  });
const hero = '<part name="value" value="{cpu.percent}"/>';
const load = { data: ['cpu.percent'] };

describe('a widget in every theme', () => {
  it.each(Object.entries(widgetExamples))('has nothing to say against the example %s', (_id, files) => {
    const { ok, messages, outlines } = look(files);
    expect({ ok, messages, themes: outlines.map(({ themes }) => themes) }).toEqual({ ok: true, messages: [], themes: [['Orbis XP', 'Orbis']] });
  });

  it('says once what does not fit, and where', () => {
    const lines = (count: number) => `<part name="line">A line below it</part>`.repeat(count);
    expect(widget(hero + lines(3), load).messages).toEqual([]);
    expect(widget(hero + lines(6), load).messages).toMatchObject([
      { message: expect.stringMatching(/^In every theme: The size small is about \d+ pixels too tall for its tile\.$/), level: 'error' },
    ]);
    const only = widget(`<part name="widget.header">X</part>${hero}<if data="theme" is="daymoon">${lines(6)}</if>`, load);
    expect(only.messages.map(({ message }) => message)).toEqual([expect.stringMatching(/^In Orbis XP: /)]);
    expect(only.outlines.map(({ themes }) => themes)).toEqual([['Orbis XP'], ['Orbis']]);
  });

  it('sends two values in one long line back as facts', () => {
    const joined = '<part name="line">{cpu.percent} left this week, full again in {uptime.seconds}</part>';
    const said = (rest: string) => widget(hero + rest, { data: ['cpu.percent', 'uptime.seconds'] }, undefined).messages;
    expect(said(joined)).toMatchObject([{ message: expect.stringMatching(/breaks ".* left this week, full again in .*" into two lines\.$/) }]);
    expect(said('<part name="line">{cpu.percent} left this week</part><part name="fact" label="New week in">{uptime.seconds}</part>')).toEqual([]);
  });

  it('refuses what is hard to read on one of the surfaces', () => {
    const css = (rule: string) => widget(`<p class="own">Load</p>${hero}`, load, `.own { ${rule} }`).messages.map(({ message }) => message);
    expect(css('color: #1a1a1a')).toEqual(['In Orbis: #1a1a1a is hard to read in dark mode.']);
    expect(css('color: var(--ink)')).toEqual([]);
    expect(css('color: #fff; background: #1a1a1a')).toEqual([]);
  });

  it('asks for words where a list can be empty', () => {
    const list = '<if data="updates" above="0"><part name="value" value="{updates}"/></if>';
    expect(widget(list, { data: ['updates'] }).messages.map(({ message }) => message)).toEqual([
      'In every theme: The size small is empty when there is nothing to show.',
    ]);
    const said = widget(`${list}<if data="updates" above="0" not><part name="name">Up to date</part></if>`, { data: ['updates'] });
    expect(said.messages).toEqual([]);
    expect(said.outlines[0]?.empty).toEqual({ small: 'Up to date' });
  });

  it('refuses a theme its large block, by its name', () => {
    const { messages } = widget(`<if data="theme" is="daymoon" not>${hero}</if><part name="line">Load</part>`, load);
    expect(messages.map(({ message }) => message)).not.toContain('The size small shows only words.');
    const checked = checkFolder(
      new Map(
        Object.entries({
          'widget.json': JSON.stringify({ api: 1, id: 'x', name: 'X', version: '1.0.0', icon: 'disk', sizes: ['small'], ...load }),
          'template.html': `<if data="theme" is="daymoon" not>${hero}</if><part name="line">Load</part>`,
        }).map(([name, text]) => [name, Buffer.from(text)]),
      ),
    );
    expect(checked.messages.map(({ message }) => message)).toEqual(['In the theme "daymoon": The size small shows only words.']);
  });

  it('shows the logo of one app, and only a whole id', () => {
    expect(widget(`<part name="icon" icon="app:jellyfin:runtipi"/>${hero}`, load).messages).toEqual([]);
    const { ok } = widget(`<part name="icon" icon="app:jellyfin"/>${hero}`, load);
    expect(ok).toBe(false);
  });
});

it('gives the guide in short topics', () => {
  expect(widgetGuide('start').length).toBeLessThan(6500);
  for (const topic of Object.keys(guideTopics)) {
    expect(isGuideTopic(topic) && widgetGuide(topic)).toBeTruthy();
    expect(widgetGuide(topic as 'start')).not.toContain('undefined');
  }
  expect(isGuideTopic('constructor')).toBe(false);
});
