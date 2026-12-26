import { useLayoutEffect } from 'react';
import { isRouteErrorResponse, useNavigate } from 'react-router';
import { currentLook } from './active-look';

type Place = { pathname: string; search: string; hash: string };
const pages = /^\/(?:monitor|updates|tasks|time-machine|app-store|apps|settings|ask|search)(?:\/|$)/;
let first: Place | null = null;
let leftAt = 0;
/** A theme that comes to a browser that did not expect one is there within this time. */
const arrives = 10_000;

/** With pages in windows, a page that cannot be loaded says so in its own window. */
export const opensInWindow = (error: unknown) =>
  typeof window !== 'undefined' &&
  Boolean(currentLook()?.windows) &&
  pages.test(window.location.pathname) &&
  !(isRouteErrorResponse(error) && error.status === 404);

const keep = () => {
  const { pathname, search, hash } = window.location;
  first = { pathname, search, hash };
};
/** The look of Orbis answers this address without a page. With pages in windows that come a moment later, it is a window. */
export function rememberFirst() {
  keep();
  leftAt = performance.now();
}

/** The document goes to Home, and the workspace opens the address that it could not load. */
export function OpenInWindow() {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    keep();
    leftAt = Number.POSITIVE_INFINITY;
    void navigate('/dashboard', { replace: true });
  }, [navigate]);
  return null;
}

export const takeFirst = () => {
  const place = performance.now() - leftAt < arrives ? first : null;
  first = null;
  return place;
};
