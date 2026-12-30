import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router';
import { appAt, pageAt, pageCategories, type PageLocation } from './page-registry';

/** What themes call the open page: "apps", "app" for the page of one app, or a page with the category that is open in it. */
export function pageNames(location: PageLocation): string[] {
  const page = pageAt(location.pathname);
  if (!page) return [];
  if (appAt(location.pathname)) return ['app'];
  const category = pageCategories[page]?.current(location);
  return category ? [page, `${page}.${category}`] : [page];
}
export const isOpenPage = (location: PageLocation, target = '') => pageNames(location).includes(target.replace(/^page:/, ''));

const places = [':root', '[part~="desktop"]', '[part~="topbar"]', '[part~="taskbar"]'].join();
/** Lets a theme style everything on the screen by the page that is open. */
export function useOpenPageMark(on: boolean) {
  const names = pageNames(useLocation()).join(' ');
  // The bars can be new after every drawing.
  useLayoutEffect(() => {
    if (!on) return;
    const marked = document.querySelectorAll<HTMLElement>(places);
    for (const element of marked) element.dataset.page = names;
    return () => {
      for (const element of marked) delete element.dataset.page;
    };
  });
}
