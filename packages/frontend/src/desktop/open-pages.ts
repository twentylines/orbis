type Place = { pathname: string; search: string; hash: string };
type OpenPages = {
  /** The address of the window in use. */
  place: () => Place;
  /** Takes every window that shows `from` somewhere else, for example after its app was removed. */
  leave: (from: string, to: string) => void;
  /** Asks about unsaved work before the session or the whole look goes away. */
  mayLeave: () => Promise<boolean>;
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
