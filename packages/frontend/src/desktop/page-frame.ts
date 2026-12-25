import { createContext, useContext } from 'react';

export type CategoryView = 'cards' | 'list' | 'icons' | 'windows';
export type PageFrame = {
  /** Room for the two-pane layouts that otherwise need a wide screen. */
  wide: boolean;
  categories: CategoryView;
  /** A window that shows a single category of its page. */
  only?: string;
  setUnsaved: (unsaved: boolean) => void;
};

/** Set only for a page inside a themed window. Without it a page fills the screen, as in the default look. */
export const PageFrameContext = createContext<PageFrame | null>(null);
export const usePageFrame = () => useContext(PageFrameContext);
