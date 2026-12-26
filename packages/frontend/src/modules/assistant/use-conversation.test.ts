import type { AssistantConversation } from '@runtipi/common/schemas/assistant';
import { expect, test } from 'vitest';
import { withDelta } from './use-conversation';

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
