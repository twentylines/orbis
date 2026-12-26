import { describe, expect, it } from 'bun:test';
import { createFormat, resolveTemplate, viewText } from '../template-view.js';
import { type AnswerData, answerSource } from './answer-kinds.js';
import { readAnswerView } from './answer-view.js';

const words = <Kind extends keyof AnswerData>(kind: Kind, data: AnswerData[Kind], types?: Record<string, string>) => {
  const { view, messages } = readAnswerView(answerSource(kind, data, types));
  expect(messages).toEqual([]);
  if (!view) throw new Error('no view');
  expect(view.kind).toBe(kind);
  return viewText(resolveTemplate(view.nodes, view, createFormat({ hour12: false, locale: 'en', timeZone: 'UTC' }))).replaceAll('\u00a0', ' ');
};

describe('the kinds of answers a theme paints', () => {
  it('ranks by any unit', () => {
    const rows = [{ title: 'Immich', icon: 'immich:store', value: 3 * 1024 ** 3, share: 100 }];
    expect(words('bars', { rows }, { 'rows.value': 'bytes' })).toContain('3 GB');
    expect(words('bars', { detail: 'Now', rows: [{ title: 'Immich', value: 12, share: 100 }] }, { 'rows.value': 'percent' })).toContain('12%');
  });

  it('offers what helps an app, and says why it stopped', () => {
    const said = words('apps', {
      running: 1,
      rows: [
        { title: 'Jellyfin', icon: 'jellyfin:store', level: 'error', state: 'Stopped', line: 'Port 8096 is taken.', action: 'start' },
        { title: 'Immich', icon: 'immich:store', level: 'success', state: 'Running' },
      ],
    });
    for (const one of ['Port 8096 is taken.', 'Start', 'Running']) expect(said).toContain(one);
    expect(said).not.toContain('Show log');
  });

  it('writes addresses, changes and facts', () => {
    expect(words('addresses', { name: 'Immich', rows: [{ title: 'At home', icon: 'home', url: 'http://10.0.0.2:2283' }] })).toContain(
      '10.0.0.2:2283',
    );
    expect(words('changes', { rows: [{ title: 'Port', before: '80', after: '8080' }], button: 'Undo', reply: 'Undo this' })).toContain('80 → 8080');
    expect(words('changes', { rows: [{ title: 'Port', before: '', after: '8080' }] })).not.toContain('→');
    expect(words('facts', { rows: [{ title: 'Uptime', value: '23', unit: 'days' }] })).toContain('23 days');
    expect(words('facts', { rows: [{ title: 'Memory', value: '9.8', unit: 'GB', share: 61 }] })).toContain('61%');
  });

  it('says that a server is away without inventing its load', () => {
    const away = words('server', { name: 'Hades', level: 'error', state: 'Offline', rows: [] });
    expect(away).toContain('Offline');
    expect(away).not.toContain('Processor');
    const here = words('server', {
      name: 'Hades',
      level: 'success',
      state: 'Online',
      address: '10.0.0.3',
      latency: 3,
      cpu: 6.4,
      rows: [{ title: 'Graphics', value: 'Intel UHD 630' }],
    });
    for (const one of ['answers in 3 ms', '6%', 'Intel UHD 630']) expect(here).toContain(one);
  });

  it('leaves out what is not known, also when it is given as undefined', () => {
    const said = words('server', {
      name: 'Hades',
      level: 'success',
      state: 'Online',
      model: undefined,
      latency: undefined,
      url: undefined,
      rows: [],
    });
    expect(said).toContain('Online');
    expect(said).not.toContain('answers in');
  });

  it('says nothing about a backup that does not exist yet', () => {
    const none = words('backups', { level: 'warning', line: 'No backup yet', kept: 0, moments: [] });
    expect(none).toContain('No backup yet');
    expect(none).not.toContain('Last');
    expect(
      words('backups', { level: 'success', last: 0, next: 86_400_000, used: 1024 ** 3, kept: 1, moments: [{ at: 0, level: 'success' }] }),
    ).toContain('Fri, Jan 2');
  });
});
