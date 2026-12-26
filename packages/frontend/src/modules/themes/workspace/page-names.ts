import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useMemo } from 'react';
import { useLook } from '../active-look';
import { pageCategories, pageDetails, pageIds, pageLabel, type PageId, type WindowNames } from './page-registry';

/** What a page or a category such as "settings.security" is called: as its window in the theme, otherwise as in Orbis. */
export const placeName = (names: WindowNames | undefined, id: string, label = pageLabel(id as PageId)) => names?.[id]?.title ?? label;
export const useWindowNames = (): WindowNames | undefined => useLook()?.theme?.windows;

/** Every page and category. `orbis` is what Orbis calls it when the theme says something else, so that both words find it. */
export function placeRows(names?: WindowNames): WidgetRow[] {
  const row = (id: string, label: string, icon: string, detail?: string): WidgetRow => {
    const title = placeName(names, id, label);
    return { id: `page:${id}`, title, icon, ...(detail && { detail }), ...(title !== label && { orbis: label }) };
  };
  return pageIds
    .filter(pageDetails)
    .flatMap((page) => [
      row(page, pageLabel(page), `page.${page}`),
      ...(pageCategories[page]?.list ?? []).map(({ id, label }) => row(`${page}.${id}`, label, `${page}.${id}`, placeName(names, page))),
    ]);
}
export function usePlaceRows() {
  const names = useWindowNames();
  return useMemo(() => placeRows(names), [names]);
}
