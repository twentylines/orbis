import type { MouseEvent } from 'react';
import type { ClusterServer } from './cluster';
import type { AppLaunchPreferences, DesktopWindowBounds } from '@runtipi/common/schemas';
import type { AppLaunchRequest } from './app-window-state';
import type { WindowArea } from './window-geometry';
import { clampAppBounds } from './app-window-layout';

export function appUrl(value?: string) {
  try {
    const url = new URL(value ?? '');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

export const appAddress = (value?: string) => appUrl(value)?.href;

const approved = new Set<string>();

export function approvePairedAddress(server: ClusterServer | undefined, address: string) {
  if (!server) return true;
  const target = appUrl(address);
  if (!target) return false;
  if (target.hostname === appUrl(server.url)?.hostname) return true;
  const key = `${server.pairing ?? server.id} ${target.origin}`;
  if (approved.has(key)) return true;
  if (!window.confirm(`Open ${target.origin}?\nOnly continue if you recognize this address for ${server.name}.`)) return false;
  approved.add(key);
  return true;
}

export function pairedLink(server?: ClusterServer) {
  const check = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 2 && !approvePairedAddress(server, event.currentTarget.href)) event.preventDefault();
  };
  return { onClick: check, onAuxClick: check };
}

export function canEmbedApp(url: string, origin: string, desktop: boolean) {
  return desktop && !appEmbeddingBoundary(url, origin);
}

export function appOpeningMode(preferences: AppLaunchPreferences, key: string, url: string, origin: string, desktop: boolean) {
  if (preferences.mode === 'tab' || !canEmbedApp(url, origin, desktop)) return 'tab';
  return preferences.apps[key]?.mode ?? preferences.mode;
}

export function appRestorePlan(
  preferences: AppLaunchPreferences,
  request: AppLaunchRequest,
  members: readonly AppLaunchRequest[],
  origin: string,
  desktop: boolean,
) {
  const url = appAddress(request.preferredUrl ?? request.launchUrl);
  if (!url) return undefined;
  const mode = appOpeningMode(preferences, request.urn, url, origin, desktop);
  const restorePair =
    mode === 'window' &&
    members.length > 1 &&
    members.every((member) => {
      if (member.urn === request.urn) return true;
      const address = appAddress(member.launchUrl);
      return Boolean(address && appOpeningMode(preferences, member.urn, address, origin, desktop) === 'window');
    });
  return { url, mode, restorePair, requests: restorePair ? members : [request] };
}

export function primaryAppAddress(destinations: { url: string }[], origin: string) {
  const addresses = destinations.flatMap(({ url }) => {
    const address = appAddress(url);
    return address ? [{ url, address }] : [];
  });
  const parent = appUrl(origin);
  if (!parent) return addresses[0]?.url;
  // Prefer an address that can be framed safely. Keep the best available
  // direct address as a tab fallback when none is eligible for a window.
  return (
    addresses.find(({ address }) => !appEmbeddingBoundary(address, parent.origin))?.url ??
    (parent.protocol === 'https:' ? addresses.find(({ address }) => address.startsWith('https:'))?.url : undefined) ??
    addresses[0]?.url
  );
}

export function initialAppBounds(area: WindowArea, saved?: DesktopWindowBounds, categories: string[] = []) {
  if (saved) return clampAppBounds(saved, area);
  const compact = categories.some((category) => ['utilities', 'security'].includes(category));
  const width =
    area.width >= 2200
      ? Math.round(area.width * (compact ? 0.52 : 0.76))
      : Math.min(compact ? 940 : 1280, Math.round(area.width * (compact ? 0.84 : 0.92)));
  const height =
    area.width >= 2200 ? Math.round(area.height * (compact ? 0.8 : 0.94)) : Math.min(compact ? 720 : 900, Math.round(area.height * 0.94));
  return clampAppBounds({ ...area, x: area.x + (area.width - width) / 2, y: area.y + (area.height - height) / 2, width, height }, area);
}

export function restoreAppBounds(area: WindowArea, floating: DesktopWindowBounds, categories: string[] = []) {
  const bounds = clampAppBounds(floating, area);
  return bounds.width >= area.width - 1 && bounds.height >= area.height - 1 ? initialAppBounds(area, undefined, categories) : bounds;
}

export type AppEmbeddingCheck = { status: 'blocked' | 'not-blocked-by-headers' | 'unknown'; reason: string };

export function isAppFramePolicyAdvisory(check?: AppEmbeddingCheck) {
  return check?.status === 'blocked' && ['x-frame-options-deny', 'x-frame-options-sameorigin', 'csp-frame-ancestors'].includes(check.reason);
}

export function shouldOfferAppWindowRecovery(check?: AppEmbeddingCheck) {
  return isAppFramePolicyAdvisory(check) || (check?.status === 'unknown' && check.reason === 'connection-refused');
}

export function compatibleAppAlternative(
  alternatives: readonly { url: string }[],
  checks: readonly { data?: AppEmbeddingCheck; isPending: boolean }[],
) {
  for (const [index, alternative] of alternatives.entries()) {
    const check = checks[index];
    if (!check || check.isPending) return;
    if (check.data?.status === 'not-blocked-by-headers') return alternative.url;
  }
}

export function appEmbeddingBoundary(url: string | undefined, origin: string): AppEmbeddingCheck | undefined {
  const target = appUrl(url);
  const source = appUrl(origin);
  if (!target || !source) return { status: 'blocked', reason: 'invalid-address' };
  if (source.protocol === 'https:' && target.protocol === 'http:') return { status: 'blocked', reason: 'mixed-content' };
  if (target.origin === source.origin) return { status: 'blocked', reason: 'same-origin' };
}

export function appEmbeddingWarning(check?: AppEmbeddingCheck) {
  if (check?.status === 'blocked') {
    if (check?.reason === 'mixed-content')
      return {
        blocked: true,
        title: 'A secure address is needed',
        description: 'This secure Orbis page cannot embed an HTTP app. Use an HTTPS app address or open a browser tab.',
      };
    if (check?.reason === 'same-origin')
      return {
        blocked: true,
        title: 'This address needs a browser tab',
        description: 'Apps at the same address as Orbis cannot run safely inside an Orbis window.',
      };
    if (check?.reason === 'invalid-address')
      return {
        blocked: true,
        title: 'An app address is needed',
        description: 'Set a complete HTTP or HTTPS app address without embedded credentials before opening its window.',
      };
    if (isAppFramePolicyAdvisory(check)) {
      const policy = check.reason === 'csp-frame-ancestors' ? 'Content Security Policy' : 'X-Frame-Options';
      return {
        blocked: false,
        title: 'The app may block this window',
        description: `The app returned a ${policy} framing restriction to the server check. Open a tab, or try the window with your browser’s sign-in.`,
      };
    }
  }
  if (check?.status === 'unknown' && check.reason === 'connection-refused')
    return {
      blocked: false,
      title: 'This app address refused the connection',
      description: 'The Orbis server could not connect to this address. Try another app address or connect directly from your browser.',
    };
  if (check?.status === 'unknown' && check.reason === 'unreachable')
    return {
      blocked: false,
      title: 'Check unavailable',
      description: 'The server could not verify this app. Your browser may still connect.',
    };
  if (check?.status === 'unknown' && check.reason === 'authentication-required')
    return {
      blocked: false,
      title: 'The app asks for sign-in',
      description: 'The server check had no app credentials. Sign in from a browser tab if sign-in in the window fails.',
    };
  if (check?.status === 'unknown' && check.reason === 'redirect')
    return {
      blocked: false,
      title: 'The app redirects',
      description: 'The server check stops at the redirect. Open a browser tab if the destination or sign-in does not work in a window.',
    };
  return undefined;
}
