import type { WindowBar } from '@runtipi/common/schemas/theme/registry';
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
  /** The whole inside of the window, for a page a theme draws itself. */
  place?: HTMLElement | null;
  /** Where the frame has its bars. A page that brings one of its own puts it there. */
  bars?: Partial<Record<WindowBar, HTMLElement>>;
  /** Takes the place of a bar of the frame until the returned function is called. */
  bringBar?: (bar: WindowBar) => () => void;
  /** Something waits here. Shown only while the window is not in use. */
  callFor?: () => void;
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

/** The unsaved work of the page in the look of Orbis. Only a change of the look asks about it. */
export const documentDrafts = new Set<string>();

/** Every form and editor says here that it holds unsaved work. Whatever would take it away asks first. Work that is being saved is not unsaved. */
export function useUnsavedWork(unsaved: boolean, { keepsTabs = false, asksItself = false }: Draft = {}) {
  const drafts = useDrafts();
  const id = useId();
  useEffect(() => {
    if (!unsaved) return;
    if (!drafts) {
      documentDrafts.add(id);
      return () => {
        documentDrafts.delete(id);
      };
    }
    drafts.set(id, { keepsTabs, asksItself });
    return () => drafts.set(id, null);
  }, [asksItself, drafts, id, keepsTabs, unsaved]);
}
