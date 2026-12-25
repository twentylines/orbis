import { createContext, useContext, useEffect, useId } from 'react';

export type CategoryView = 'cards' | 'list' | 'icons' | 'windows';
export type PageFrame = {
  /** Room for the two-pane layouts that otherwise need a wide screen. */
  wide: boolean;
  categories: CategoryView;
  /** A window that shows a single category of its page. */
  only?: string;
  /** Keys that belong to no control go to the window in use. */
  inUse: () => boolean;
};

/** Set only for a page inside a themed window. Without it a page fills the screen, as in the default look. */
export const PageFrameContext = createContext<PageFrame | null>(null);
export const usePageFrame = () => useContext(PageFrameContext);

export type Draft = {
  /** It stays while the page only changes its `tab`. */
  keepsTabs?: boolean;
  /** The page asks by itself before it is left inside its window. */
  asksItself?: boolean;
};
/** The unsaved work of one window. */
export type Drafts = {
  set: (id: string, draft: Draft | null) => void;
  /** For what a page takes away without going anywhere, such as a panel with an editor. */
  mayDiscard: () => Promise<boolean>;
};
export const DraftsContext = createContext<Drafts | null>(null);
/** Null in the look of Orbis, where nothing is asked that was not asked before. */
export const useDrafts = () => useContext(DraftsContext);

/** Every form and editor says here that it holds unsaved work. Whatever would take it away asks first. Work that is being saved is not unsaved. */
export function useUnsavedWork(unsaved: boolean, { keepsTabs = false, asksItself = false }: Draft = {}) {
  const drafts = useDrafts();
  const id = useId();
  useEffect(() => {
    if (!drafts || !unsaved) return;
    drafts.set(id, { keepsTabs, asksItself });
    return () => drafts.set(id, null);
  }, [asksItself, drafts, id, keepsTabs, unsaved]);
}
