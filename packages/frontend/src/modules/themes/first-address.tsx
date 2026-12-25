import { useLayoutEffect } from 'react';
import { isRouteErrorResponse, useNavigate } from 'react-router';
import { currentLook } from './active-look';

type Place = { pathname: string; search: string; hash: string };
const pages = /^\/(?:monitor|updates|tasks|time-machine|app-store|apps|settings)(?:\/|$)/;
let first: Place | null = null;

/** With pages in windows, a page that cannot be loaded says so in its own window. */
export const opensInWindow = (error: unknown) =>
  typeof window !== 'undefined' &&
  Boolean(currentLook()?.windows) &&
  pages.test(window.location.pathname) &&
  !(isRouteErrorResponse(error) && error.status === 404);

/** The document goes to Home, and the workspace opens the address that it could not load. */
export function OpenInWindow() {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    const { pathname, search, hash } = window.location;
    first = { pathname, search, hash };
    void navigate('/dashboard', { replace: true });
  }, [navigate]);
  return null;
}

export const takeFirst = () => {
  const place = first;
  first = null;
  return place;
};
