import { expect, it } from 'bun:test';
import { checkFolder } from './check.js';
import { isThemeTopic, themeGuideText, themeTopics, type ThemeTopic } from './guide.js';
import { actions, data, iconNames, lists, modules, parts, slots, sounds, templateNames, tokens } from './registry.js';
import { isId } from './manifest.js';
import { starterId, starterTheme } from './starter.js';

const every = Object.keys(themeTopics) as ThemeTopic[];
const check = (files: Record<string, string>) =>
  checkFolder(new Map(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)])));

it('starts short and gives every topic it lists', () => {
  const start = themeGuideText();
  expect(start.length).toBeLessThan(6000);
  for (const topic of every) {
    expect(start).toContain(`- ${topic}: ${themeTopics[topic]}`);
    expect(themeGuideText(topic).length).toBeLessThan(25_000);
  }
  expect(['start', 'toString', ''].some(isThemeTopic)).toBe(false);
});

it.each([
  ['looks', Object.keys(tokens)],
  ['parts', Object.keys(parts)],
  ['templates', [...Object.keys(slots), ...templateNames.filter((name) => name !== 'widget' && !name.startsWith('page.'))]],
  ['actions', Object.keys(actions)],
  ['data', [...Object.keys(data), ...Object.keys(lists)]],
  ['modules', [...Object.keys(modules), ...templateNames.filter((name) => name.startsWith('page.')).map((name) => name.slice(5))]],
  ['extras', [...iconNames, ...Object.keys(sounds)]],
] as const)('%s has every name of its kind', (topic, names) => {
  const text = `${themeGuideText(topic)}${themeGuideText()}`;
  expect(names.length).toBeGreaterThan(0);
  expect(names.filter((name) => !text.includes(name))).toEqual([]);
});

it('gives a starter that the check has nothing to say about', () => {
  const { messages, fit } = check(starterTheme('green-hills', 'Green "hills" \\ {x}'));
  expect(messages).toEqual([]);
  expect(fit.state).toBe('works');
  expect(themeGuideText()).toContain(starterTheme('green-hills', 'Green hills')['templates/question.html'] ?? 'missing');
});

it('makes an id from any name', () => {
  expect(starterId('  Grüne Hügel! ')).toBe('grune-hugel');
  expect(starterId('日本')).toBe('my-theme');
  expect(starterId('Hills', ['hills', 'hills-2'])).toBe('hills-3');
  for (const name of ['Orbis', 'Default', 'Settings', '-', `${'a'.repeat(49)} b`, 'x'.repeat(200)]) {
    const id = starterId(name);
    expect(isId(id)).toBe(true);
    expect(check(starterTheme(id, 'Name')).messages).toEqual([]);
  }
});
