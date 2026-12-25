import { createContext, useLayoutEffect, useState, type ComponentType, type ReactNode, type RefObject } from 'react';

export type QuestionShape = 'dialog' | 'sheet' | 'bar' | 'balloon' | 'inline';
export type QuestionSign = 'question' | 'warning' | 'info';
export type QuestionForm = {
  shape: QuestionShape;
  /** Stands around the answers and writes the heading and the explanation itself. */
  Template?: ComponentType<{ danger: boolean; sign: QuestionSign; children: ReactNode }>;
};
/** How a theme asks. Null is the way of Orbis. */
export const QuestionFormContext = createContext<QuestionForm | null>(null);

export type Tell = (piece: 'title' | 'text', id: string, words: string | null) => void;
/** Inside a template the heading and the explanation are only told to it. */
export const TellContext = createContext<Tell | null>(null);

/** Behind everything else in a dialog of a theme, for answers that a form has before its fields. Null until it is there. */
export const DialogEndContext = createContext<HTMLElement | null | undefined>(undefined);

/** The place in the window that asks. Null when no window does, undefined until it is known. */
export function useQuestionPlace(wanted: boolean, asker?: RefObject<HTMLElement | null>) {
  const [place, setPlace] = useState<HTMLElement | null>();
  useLayoutEffect(() => {
    if (!wanted) return;
    const own = (asker?.current ?? document.activeElement)?.closest('.page-window:not([hidden])');
    const asking = own ?? document.querySelector('.page-window[data-active="true"]:not([hidden])');
    setPlace(asking?.querySelector<HTMLElement>('.page-window-question') ?? null);
    return () => setPlace(undefined);
  }, [wanted, asker]);
  return place;
}
