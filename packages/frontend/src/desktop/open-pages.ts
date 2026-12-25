import type { Drafts } from './page-frame';

type Place = { pathname: string; search: string; hash: string };
type OpenPages = {
  /** The address of the window in use. */
  place: () => Place;
  /** Takes every window that shows `from` somewhere else, for example after its app was removed. */
  leave: (from: string, to: string) => void;
  /** Asks about unsaved work before the session or the whole look goes away. */
  mayLeave: () => Promise<boolean>;
  unsaved: () => boolean;
  /** The unsaved work of something that is no page window, such as the settings of an app window. */
  drafts: (owner: string, title: string) => Drafts;
};
let open: OpenPages | null = null;

/** Set while pages are windows. In the default look there is one page and the router knows it. */
export function setOpenPages(pages: OpenPages) {
  open = pages;
  return () => {
    if (open === pages) open = null;
  };
}
export const openPages = () => open;

/** Before something that ends every page window, such as an update. The look of Orbis has one page and goes on as always. */
export const mayLeavePages = async () => (await open?.mayLeave()) ?? true;

/** Does it at once in the look of Orbis. Beside page windows it asks about the unsaved work of these app windows first. */
export function discardThen(apps: readonly { urn: string; name: string }[], action: () => void) {
  const pages = open;
  if (!pages) return action();
  void (async () => {
    for (const { urn, name } of apps) if (!(await pages.drafts(`app:${urn}`, name).mayDiscard())) return;
    action();
  })();
}
