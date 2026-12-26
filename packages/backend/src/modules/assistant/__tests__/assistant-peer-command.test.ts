import { fromPartial } from '@total-typescript/shoehorn';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import { afterEach, expect, it, vi } from 'vitest';
import { CommandDecisions, type CommandScope, commandDigest, decisionDigest, suggestionLife } from '../assistant-peer-command';

const scope: CommandScope = { from: 'amber', to: 'blue', pairing: 'pair-1', access: 'all', actor: 3, conversation: 'talk-1' };
const input = { command: 'chmod 600 /etc/example', access: 'root', reason: 'Protect the file' };
const card = fromPartial<AssistantAction>({
  id: 'card-1',
  at: 1000,
  code: input.command,
  rootCommand: true,
  details: [{ label: 'Why', value: input.reason }],
  approval: { revision: 'one' },
});
const digest = commandDigest(scope, card, input);

afterEach(() => vi.useRealTimers());

it.each([
  ['requesting server', { from: 'green' }],
  ['target server', { to: 'green' }],
  ['pairing', { pairing: 'pair-2' }],
  ['person', { actor: 4 }],
  ['conversation', { conversation: 'talk-2' }],
  ['permission', { access: 'ask' }],
] as const)('fits no other %s', (_what, other) => {
  expect(commandDigest({ ...scope, ...other }, card, input)).not.toBe(digest);
});

it.each([
  ['card', { id: 'card-2' }],
  ['time', { at: 2000 }],
  ['shown command', { code: 'chmod 777 /etc/example' }],
  ['shown facts', { details: [{ label: 'Why', value: 'Refresh' }] }],
  ['root notice', { rootCommand: undefined }],
] satisfies [string, Partial<AssistantAction>][])('fits no other %s', (_what, other) => {
  expect(commandDigest(scope, { ...card, ...other }, input)).not.toBe(digest);
});

it('fits no other command, no automatic decision and no other private values', () => {
  expect(commandDigest(scope, card, { ...input, command: 'chmod 777 /etc/example' })).not.toBe(digest);
  expect(decisionDigest(digest, false, undefined)).not.toBe(decisionDigest(digest, true, undefined));
  expect(decisionDigest(digest, true, [{ name: 'a', value: '1' }])).not.toBe(decisionDigest(digest, true, [{ name: 'a', value: '2' }]));
});

it('confirms a command once, only to its own pairing and only while it is being sent', async () => {
  const decisions = new CommandDecisions();
  const refused = { error: expect.any(String) };
  const { signal } = new AbortController();
  expect(decisions.take('card-1', 'pair-1', digest)).toEqual(refused);
  await decisions.dispatch('card-1', 'pair-1', digest, Date.now() + suggestionLife, signal, async () => {
    expect(decisions.take('card-1', 'pair-2', digest)).toEqual(refused);
    expect(decisions.take('card-1', 'pair-1', 'other')).toEqual(refused);
    expect(decisions.take('card-2', 'pair-1', digest)).toEqual(refused);
    expect(decisions.take('card-1', 'pair-1', digest)).toEqual({ approved: digest });
    expect(decisions.take('card-1', 'pair-1', digest)).toEqual(refused);
  });
  await decisions.dispatch('card-1', 'pair-1', digest, Date.now() + suggestionLife, signal, async () => undefined);
  expect(decisions.take('card-1', 'pair-1', digest)).toEqual(refused);
});

it('confirms nothing after an hour or after a stop', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  const decisions = new CommandDecisions();
  const stop = new AbortController();
  const send = vi.fn(async () => {
    vi.setSystemTime(suggestionLife);
    expect(decisions.take('card-1', 'pair-1', digest)).toHaveProperty('error');
  });
  await decisions.dispatch('card-1', 'pair-1', digest, suggestionLife, stop.signal, send);
  await expect(decisions.dispatch('card-1', 'pair-1', digest, suggestionLife, stop.signal, send)).rejects.toThrow('expired');
  await decisions.dispatch('card-1', 'pair-1', digest, suggestionLife * 2, stop.signal, async () => {
    stop.abort();
    expect(decisions.take('card-1', 'pair-1', digest)).toHaveProperty('error');
  });
  await expect(decisions.dispatch('card-1', 'pair-1', digest, suggestionLife * 2, stop.signal, send)).rejects.toThrow('expired');
  expect(send).toHaveBeenCalledTimes(1);
});
