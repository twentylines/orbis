import type { AssistantLive, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { liveAnswer } from '../assistant-live';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function answer() {
  const changed = new Subject<'state' | 'text'>();
  const part = { type: 'text' as const, text: 'Hi 👋' };
  const message: AssistantMessage = { id: 'answer', role: 'assistant', at: 0, state: 'running', parts: [part] };
  const listen = (delta = true) => {
    const updates: AssistantLive[] = [];
    const events = liveAnswer(
      changed,
      () => message,
      () => ({ running: message.state === 'running', message }),
      delta,
    ).subscribe(({ data }) => updates.push(structuredClone(data)));
    return { updates, events };
  };
  const append = (text: string) => {
    part.text += text;
    changed.next('text');
    vi.advanceTimersByTime(80);
  };
  return { message, part, changed, listen, append };
}

it('sends append offsets in UTF-16 only on request and resets on replacement, structural events, reconnect and completion', () => {
  const { listen, append, message, part, changed } = answer();
  const { updates, events } = listen();
  const old = listen(false);
  append(' there');
  expect(updates[0]).toEqual({ running: true, message: { ...message, parts: [{ type: 'text', text: 'Hi 👋' }] } });
  expect(updates[1]).toEqual({ running: true, message: null, delta: { id: message.id, index: 0, offset: 5, text: ' there' } });
  expect(old.updates[1]).toEqual({ running: true, message });
  expect(listen().updates[0]).toEqual({ running: true, message });
  part.text = '[masked]';
  append('.');
  expect(updates.at(-1)).toEqual({ running: true, message });
  changed.next('state');
  append(' after a save');
  expect(updates.at(-1)).toEqual({ running: true, message });
  message.parts.push({ type: 'tool', title: 'Read' });
  changed.next('state');
  expect(updates.at(-1)).toEqual({ running: true, message });
  message.state = 'done';
  changed.complete();
  expect(updates.at(-1)).toEqual({ running: false, message });
  expect(events.closed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])('keeps a quiet stream alive until disconnect (delta=%s)', (delta) => {
  const { listen, append } = answer();
  const { updates, events } = listen(delta);
  vi.advanceTimersByTime(9900);
  append('!');
  vi.advanceTimersByTime(9999);
  expect(updates).toHaveLength(2);
  vi.advanceTimersByTime(10001);
  expect(updates.slice(2)).toEqual(Array(2).fill({ running: true, message: null }));
  events.unsubscribe();
  expect(vi.getTimerCount()).toBe(0);
});
