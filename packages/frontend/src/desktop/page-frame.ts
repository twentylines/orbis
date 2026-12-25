import { createContext, useContext, useEffect, useId } from 'react';

export type CategoryView = 'cards' | 'list' | 'icons' | 'windows';
export type PageFrame = {
  /** Room for the two-pane layouts that otherwise need a wide screen. */
  wide: boolean;
  categories: CategoryView;
  /** A window that shows a single category of its page. */
  only?: string;
  setUnsaved: (draft: string, unsaved: boolean) => void;
  /** Keys that belong to no control go to the window in use. */
  inUse: () => boolean;
};

/** Set only for a page inside a themed window. Without it a page fills the screen, as in the default look. */
export const PageFrameContext = createContext<PageFrame | null>(null);
export const usePageFrame = () => useContext(PageFrameContext);

/** Every form and editor says here that it holds unsaved work. A window asks before it closes, logs out or changes its look. */
export function useUnsavedWork(unsaved: boolean) {
  const setUnsaved = usePageFrame()?.setUnsaved;
  const id = useId();
  useEffect(() => {
    if (!setUnsaved || !unsaved) return;
    setUnsaved(id, true);
    return () => setUnsaved(id, false);
  }, [id, setUnsaved, unsaved]);
}
