let waiting = '';
const listeners = new Set<() => void>();

/** Hands a question to the window of the assistant. It is only filled in, because sending it hands it to the AI company. */
export function fillAskWindow(question: string) {
  waiting = question;
  for (const listener of listeners) listener();
}
export function takeQuestion() {
  const question = waiting;
  waiting = '';
  return question;
}
export function onQuestion(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
