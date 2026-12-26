import type { AssistantReport } from '@runtipi/common/schemas/assistant';
import { useSyncExternalStore } from 'react';

type Wish = { question: string; conversation?: string; now?: boolean; report?: AssistantReport };
let waiting: Wish = { question: '' };
let looked: string | undefined;
const listeners = new Set<() => void>();
const lookers = new Set<() => void>();
const listenTo = (all: Set<() => void>) => (listener: () => void) => {
  all.add(listener);
  return () => {
    all.delete(listener);
  };
};

/** Hands a question to the window of the assistant. It is only filled in, because sending it hands it to the AI company. A report and a question with `now` are sent. */
export function fillAskWindow(question: string, more: Omit<Wish, 'question'> = {}) {
  waiting = { question, ...more };
  for (const listener of listeners) listener();
}
export function takeWish() {
  const wish = waiting;
  waiting = { question: '' };
  return wish;
}
export const onQuestion = listenTo(listeners);

/** The window of the assistant shows this conversation. */
export function lookAt(conversation: string | undefined) {
  looked = conversation;
  for (const listener of lookers) listener();
}
const listenToLooks = listenTo(lookers);
export const useLookedAt = () => useSyncExternalStore(listenToLooks, () => looked);
