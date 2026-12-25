import { confirmDiscard } from './confirmation';
import { openPages } from './open-pages';
import { documentDrafts } from './page-frame';

export const unsavedInDocument = () => openPages()?.unsaved() === true || documentDrafts.size > 0;
/** Asks before the whole page is drawn anew. */
export async function mayLeaveDocument() {
  const pages = openPages();
  if (pages) return pages.mayLeave();
  return !documentDrafts.size || confirmDiscard('This page has changes that are not saved.');
}
