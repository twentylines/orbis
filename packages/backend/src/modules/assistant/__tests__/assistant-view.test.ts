import { it, expect } from 'vitest';
import type { AssistantMessage } from '@runtipi/common/schemas/assistant';
import { Secrets } from '../assistant-secrets';
import { showView } from '../assistant-view';

it('bounds views by count and total UTF-8 bytes and makes room for replacements', () => {
  const message: AssistantMessage = { id: 'answer', role: 'assistant', parts: [], at: 1 };
  const secrets = new Secrets();
  const draw = (id?: string, rows = 1) =>
    JSON.parse(
      showView(
        message,
        { id, title: 'Notes', template: '<p>Notes</p>', data: { notes: Array.from({ length: rows }, () => ({ text: '界'.repeat(1000) })) } },
        secrets,
      ),
    ).id as string;
  const first = draw(undefined, 60);
  expect(() => draw(undefined, 40)).toThrow('256 KiB');
  expect(message.parts).toHaveLength(1);
  expect(draw(first, 40)).toBe(first);
  draw(undefined, 40);
  for (let i = 0; i < 6; i++) draw();
  expect(() => draw()).toThrow('Eight views');
  expect(draw(first)).toBe(first);
  expect(message.parts).toHaveLength(8);
});
