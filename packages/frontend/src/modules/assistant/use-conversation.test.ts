import type { AssistantConversation } from '@runtipi/common/schemas/assistant';
import { QueryClient } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { followLive, withDelta } from './use-conversation';

const streams = vi.hoisted(() => [] as { event: (event: { data: string }) => void; closed: boolean }[]);
vi.mock('@/lib/dashboard-event-stream', () => ({
  openDashboardEventStream: (_url: URL, handlers: { event: (event: { data: string }) => void }) => {
    const stream = { event: handlers.event, closed: false };
    streams.push(stream);
    return () => {
      stream.closed = true;
    };
  },
}));

const conversation = {
  id: 'c',
  messages: [
    { id: 'q', role: 'person', at: 1, parts: [{ type: 'text', text: 'Why?' }] },
    { id: 'a', role: 'assistant', at: 2, state: 'running', parts: [{ type: 'text', text: 'Because ' }] },
  ],
} as unknown as AssistantConversation;

test('adds words to the text they continue and leaves earlier messages as they are', () => {
  const next = withDelta(conversation, { id: 'a', index: 0, offset: 8, text: 'the disk is full.' });
  expect(next?.messages[1]?.parts[0]).toEqual({ type: 'text', text: 'Because the disk is full.' });
  expect(next?.messages[0]).toBe(conversation.messages[0]);
  expect(conversation.messages[1]?.parts[0]).toEqual({ type: 'text', text: 'Because ' });
});

test('guesses nothing when the words do not fit', () => {
  expect(withDelta(conversation, { id: 'a', index: 0, offset: 7, text: 'x' })).toBeUndefined();
  expect(withDelta(conversation, { id: 'b', index: 0, offset: 8, text: 'x' })).toBeUndefined();
  expect(withDelta(conversation, { id: 'a', index: 1, offset: 0, text: 'x' })).toBeUndefined();
  expect(withDelta(conversation, { id: 'q', index: 0, offset: 4, text: 'x' })).toBeUndefined();
});

test('two places showing one answer share one line, so every word arrives once', () => {
  streams.length = 0;
  const client = new QueryClient();
  const key = ['orbis-assistant', 'conversation', 'c'];
  client.setQueryData(key, conversation);
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const first = followLive(client, 'c');
  const second = followLive(client, 'c');
  expect(streams).toHaveLength(1);
  let offset = 8;
  for (const word of ['the ', 'disk ', 'is ', 'full', '.']) {
    streams[0]?.event({ data: JSON.stringify({ running: true, message: null, delta: { id: 'a', index: 0, offset, text: word } }) });
    offset += word.length;
  }
  expect(client.getQueryData<AssistantConversation>(key)?.messages[1]?.parts[0]).toEqual({ type: 'text', text: 'Because the disk is full.' });
  expect(invalidate).not.toHaveBeenCalled();
  first();
  first();
  expect(streams[0]?.closed).toBe(false);
  second();
  expect(streams[0]?.closed).toBe(true);
  expect(streams).toHaveLength(1);
});
