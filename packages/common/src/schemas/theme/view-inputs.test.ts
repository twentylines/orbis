import { describe, expect, it } from 'bun:test';
import { createFormat, resolveTemplate, viewText } from '../template-view.js';
import { readAnswerView, type AnswerViewSource } from './answer-view.js';
import { followInputs, givenText, inputLimits, readGiven, type Given, type ViewInput } from './view-inputs.js';

const format = createFormat({ locale: 'en', hour12: false });
const source = {
  data: {
    price: 12,
    apps: [
      { title: 'Immich', kind: 'Media', used: 9 },
      { title: 'Jellyfin', kind: 'Media', used: 4 },
      { title: 'Vaultwarden', kind: 'Tools', used: 1 },
    ],
    years: [{ year: 1 }, { year: 2 }, { year: 3 }],
    plans: [
      { title: 'Small', cost: 5 },
      { title: 'Large', cost: 20 },
    ],
  },
  inputs: {
    people: { kind: 'slider', label: 'People', min: 1, max: 12, value: 4, unit: 'guests' },
    drinks: { kind: 'switch', label: 'Drinks' },
    kind: { kind: 'choice', label: 'Kind of app', options: ['All', 'Media', 'Tools'] },
    plan: { kind: 'choice', label: 'Plan', options: 'plans' },
    note: { kind: 'text', label: 'Note', optional: true },
    day: { kind: 'date', label: 'Day', min: '2027-01-01' },
  },
  computed: {
    total: 'people * price + drinks * 5',
    everything: 'sum(apps.used)',
    apps: "kind = 'Media' and used >= people",
    'years.saved': 'year * plan.cost',
    'apps.share': 'round(used / everything * 100, 1)',
  },
  template: `<input name="people"/><input name="drinks"><input name="kind"/><input name="plan"/><input name="note"/><input name="day"/>
<part name="value" value="{own.total}"/><p>{own.plan.cost} a month, {own.apps} apps</p>
<repeat items="own.apps"><p>{title} {share}</p></repeat><part name="chart" kind="bars" items="own.years" value="{saved}"/>
<if data="own.drinks"><p>With drinks</p></if><part name="button" action="send">Plan it for {own.people}</part>`,
} satisfies AnswerViewSource;

const drawn = (given: Record<string, Given>, over: Partial<AnswerViewSource> = {}) => {
  const { view, messages } = readAnswerView({ ...source, ...over });
  expect(messages).toEqual([]);
  if (!view) throw new Error('no view');
  const scope = followInputs(view, given, view.values);
  return viewText(resolveTemplate(view.nodes, { types: view.types, ...scope }, format));
};
const refused = (over: Partial<Record<keyof AnswerViewSource, unknown>>) => {
  const { view, messages } = readAnswerView({ ...source, ...over } as AnswerViewSource);
  expect(view).toBeNull();
  expect(messages[0]?.fix).toBeTruthy();
  return messages[0]?.message;
};
const only = (input: object, computed?: Record<string, string>) => refused({ inputs: { one: input }, computed, template: '<input name="one"/>' });

describe('what a person sets in an answer', () => {
  it('changes totals, lists, charts and conditions at once', () => {
    const before = drawn({});
    expect(before).toContain('[large] 48');
    expect(before).toContain('5 a month, 2 apps');
    expect(before).toContain('Jellyfin 28.6');
    expect(before).not.toContain('With drinks');
    const after = drawn({ people: 6, drinks: true, plan: 'Large' });
    expect(after).toContain('[large] 77');
    expect(after).toContain('20 a month, 1 apps');
    expect(after).not.toContain('Jellyfin');
    expect(after).toContain('3 values from 20 to 60');
    expect(after).toContain('With drinks');
    expect(after).toContain('Plan it for 6');
  });

  it('shows a dash for what cannot be worked out, and keeps the entries of a list', () => {
    const inputs = { ...source.inputs, people: { kind: 'number', label: 'People' } };
    expect(drawn({ people: '' }, { inputs })).toContain('[large] –');
    expect(drawn({ people: '' }, { inputs })).toContain('3 apps');
    const divided = { ...source.computed, total: 'price / drinks' };
    expect(drawn({}, { computed: divided })).toContain('[large] –');
  });

  it('compares days as the viewer sees them', () => {
    const template = '<input name="from"/><input name="to"/><p>{own.nights} nights {own.after}</p>';
    const inputs = { from: { kind: 'date', label: 'From' }, to: { kind: 'date', label: 'To' } };
    const computed = { nights: 'days(from, to)', after: 'to > from' };
    expect(drawn({ from: '2027-03-27', to: '2027-03-29' }, { template, inputs, computed })).toContain('2 nights Yes');
  });

  it('says what a control stands for in words', () => {
    const slider: ViewInput = { kind: 'slider', label: 'Size', min: 0, max: 1e7, step: 1, unit: 'GB', value: 0 };
    expect(givenText(slider, 1_234_567, format)).toBe('1234567 GB');
    expect(givenText({ kind: 'number', label: 'Share', unit: '%' }, '2.5', format)).toBe('2.5%');
    expect(givenText({ kind: 'switch', label: 'Drinks', value: false }, true, format)).toBe('Yes');
    expect(givenText({ kind: 'time', label: 'At' }, '18:30', format)).toBe('18:30');
    expect(givenText({ kind: 'text', label: 'Name', length: 10 }, '  Ann ', format)).toBe('Ann');
  });

  it('says what is wrong with something that was typed', () => {
    const number: ViewInput = { kind: 'number', label: 'People', min: 1, max: 20, step: 1 };
    expect([readGiven(number, ''), readGiven(number, '1.5'), readGiven(number, '30'), readGiven({ ...number, optional: true }, '')]).toEqual([
      { problem: 'Enter a number.' },
      { problem: 'Enter a whole number.' },
      { problem: 'Enter a number from 1 to 20.' },
      {},
    ]);
    expect(readGiven({ kind: 'date', label: 'Day' }, '2027-02-30').problem).toBe('Choose a date.');
    expect(readGiven({ kind: 'time', label: 'At', min: '18:00' }, '17:59').problem).toMatch(/^Choose .+ or later\.$/);
  });
});

describe('a view that cannot be used', () => {
  it('has a plain reason for each control', () => {
    expect(refused({ inputs: [] })).toBe('"inputs" is not an object.');
    expect(only({ kind: 'dial', label: 'One' })).toBe('"one" has no known kind.');
    expect(only({ kind: 'switch' })).toBe('"one" has no label.');
    expect(only({ kind: 'switch', label: 'One', onclick: 'x' })).toBe('"one" cannot have "onclick".');
    expect(only({ kind: 'slider', label: 'One', min: 1 })).toBe('"one" needs min and max.');
    expect(only({ kind: 'slider', label: 'One', min: 5, max: 1 })).toBe('"one" has a min that is not below its max.');
    expect(only({ kind: 'slider', label: 'One', min: 0, max: 1e9 })).toBe('"one" has a step that does not fit its range.');
    expect(only({ kind: 'slider', label: 'One', min: 0, max: 5, value: 9 })).toBe('"one" starts with a value it does not allow.');
    expect(only({ kind: 'number', label: 'One', max: 1e13 })).toBe('"one" has a max that is not a usable number.');
    expect(only({ kind: 'choice', label: 'One', options: ['A'] })).toBe('"one" has options that cannot be offered.');
    expect(only({ kind: 'choice', label: 'One', options: ['A', 'A'] })).toBe('"one" has options that cannot be offered.');
    expect(only({ kind: 'choice', label: 'One', options: 'nothing' })).toBe('"one" takes its options from "nothing", which is not a list.');
    expect(only({ kind: 'choice', label: 'One', options: 'years' })).toBe('"one" has options that cannot be offered.');
    expect(only({ kind: 'text', label: 'One', length: 5000 })).toBe('"one" has a length that cannot be used.');
    expect(only({ kind: 'text', label: 'x'.repeat(61) })).toBe('"one" has a label that cannot be used.');
    expect(only({ kind: 'date', label: 'One', min: 'today' })).toBe('"one" has a min that is not a date.');
    const many = Object.fromEntries(Array.from({ length: inputLimits.inputs + 1 }, (_, at) => [`n${at}`, { kind: 'switch', label: `N${at}` }]));
    expect(refused({ inputs: many })).toBe('"inputs" has more than 12 entries.');
    expect(refused({ inputs: { price: { kind: 'switch', label: 'Price' } } })).toBe('"price" is there twice.');
    expect(refused({ inputs: { a: { kind: 'switch', label: 'Same' }, b: { kind: 'switch', label: 'Same' } } })).toBe('Two inputs are called "Same".');
  });

  it('has a plain reason for each calculation', () => {
    const sum = (total: unknown) => refused({ computed: { total } });
    expect(sum(5)).toBe('The calculation of "total" is not text.');
    expect(sum('people *')).toBe('The calculation of "total" ends too early.');
    expect(sum('(people')).toBe('The calculation of "total" has no ")" where one is needed.');
    expect(sum('people price')).toBe('The calculation of "total" is not clear at "price".');
    expect(sum('people; alert(1)')).toBe('The calculation of "total" is not clear at "; alert(1)".');
    expect(sum('constructor')).toBe('The calculation of "total" uses "constructor", which is not known there.');
    expect(sum('fetch(people)')).toBe('The calculation of "total" uses "fetch", which is not known there.');
    expect(sum('later + 1')).toBe('The calculation of "total" uses "later", which is not known there.');
    expect(sum('note + 1')).toBe('The calculation of "total" uses "+" with something that is not a number.');
    expect(sum('note = people')).toBe('The calculation of "total" compares two different things with "=".');
    expect(sum('sum(apps.title)')).toBe('The calculation of "total" uses "apps.title", which is not a number.');
    expect(sum(`people${' + 1'.repeat(60)}`)).toBe('The calculation of "total" is longer than 200 characters.');
    expect(refused({ computed: { apps: 'used + 1' } })).toBe('"apps" says which entries stay, so it has to be a comparison.');
    expect(refused({ computed: { 'apps.used': 'used + 1' } })).toBe('"apps.used" cannot be worked out.');
    expect(refused({ computed: { total: 'people' }, types: { total: 'text' } })).toBe('"total" cannot be shown as text.');
  });

  it('places each input once and has one button that sends', () => {
    const inputs = { one: { kind: 'switch', label: 'One' } };
    const wrong = (template: string, given: object = inputs) => refused({ inputs: given, computed: undefined, template });
    expect(wrong('<p>Nothing</p>')).toBe('The input "one" is nowhere in the template.');
    expect(wrong('<input name="one"/><input name="one"/>')).toBe('The input "one" can only be there once, outside of lists and buttons.');
    expect(wrong('<input name="two"/>')).toBe('There is no input called "two".');
    expect(wrong('<repeat items="own.apps"><input name="one"/></repeat>')).toContain('can only be there once');
    const send = '<part name="button" action="send">Send</part>';
    expect(wrong(`<input name="one"/>${send}${send}`)).toContain('once and outside of lists');
    expect(wrong('<input name="one"/><part name="button" action="send"/>')).toContain('has no words');
    expect(wrong('<input name="one"/><part name="button" action="reply" target="Delete all">Go</part>')).toBe(
      'A view with inputs has no other answers.',
    );
    expect(wrong(send, {})).toContain('sends everything the person set');
    expect(readAnswerView({ template: '<input name="one"/>' }).messages[0]?.message).toBe('There is no input called "one".');
  });
});
