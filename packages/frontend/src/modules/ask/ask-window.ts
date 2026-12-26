import { useSyncExternalStore } from 'react';

type Wish = { question: string; conversation?: string };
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

/** Hands a question to the window of the assistant. It is only filled in, because sending it hands it to the AI company. */
export function fillAskWindow(question: string, conversation?: string) {
  waiting = { question, conversation };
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
