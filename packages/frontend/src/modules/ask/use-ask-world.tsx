import { useDecided } from '@/modules/themes/active-look';
import { ServerMark } from '@/components/server-mark/server-mark';
import { useQuery } from '@tanstack/react-query';
import { IconBrandDocker, IconExternalLink } from '@tabler/icons-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useAppContext } from '@/context/app-context';
import { appDestinations } from '@/desktop/app-destinations';
import { primaryAppAddress } from '@/desktop/app-opening';
import { dockerCardId, dockerInventory, dockerStatus } from '@/desktop/docker-inventory';
import { useClusterApps, usePairedServers } from '@/desktop/paired-apps';
import { privateAppAccessMessage } from '@/desktop/platform-access';
import { useSsh } from '@/modules/settings/hooks/use-ssh';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import type { KnownApp } from './ask-row';
import { askPlaces } from './places';
import type { AskApp, AskWorld, Verb } from './understand';

const settled = ['running', 'stopped'];

/** Everything the bar can name, from what Orbis already has. */
export function useAskWorld(open: boolean, chat = false) {
  const { user, userSettings } = useAppContext();
  const { t } = useTranslation();
  const access = usePlatformAccess();
  const ssh = useSsh(open).data?.available === true;
  const decided = useDecided();
  const operator = user.operator === true;
  const advanced = userSettings.advancedSettings === true;
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: open || chat, staleTime: 15_000 });
  const docker = useQuery({ ...dockerInventory, enabled: open, retry: false });
  const links = useQuery({ ...getLinksOptions(), enabled: open, staleTime: 15_000, retry: false });
  const servers = usePairedServers();
  const paired = useClusterApps(servers, { needed: open, health: false });
  const { places, settings, sections } = useMemo(
    () => askPlaces({ operator, advanced, http: window.location.protocol === 'http:', tailscale: access.detected, ssh, decided }),
    [operator, advanced, access.detected, ssh, decided],
  );

  const apps: AskApp[] = [];
  const known = new Map<string, KnownApp>();
  const add = (app: KnownApp, kind: AskApp['kind'], verbs: Verb[], words?: string) => {
    apps.push({ key: app.key, name: app.name, kind, verbs, words });
    known.set(app.key, app);
  };
  for (const { info, app, metadata } of installed.data?.installed ?? []) {
    if (!info.available) continue;
    const [id = '', store = ''] = info.urn.split(':');
    const path = `/apps/${store === '_user' ? '' : `${encodeURIComponent(store)}/`}${encodeURIComponent(id)}`;
    const url = primaryAppAddress(appDestinations({ info, app, metadata }, userSettings, window.location.hostname, access), window.location.origin);
    const running = app.status === 'running';
    const update = app.version < metadata.latestVersion && app.ignoredVersion !== metadata.latestVersion;
    const verbs: Verb[] = ['manage'];
    if (url) verbs.push('tab');
    if (operator) {
      verbs.push('logs');
      if (running) verbs.push('restart', 'stop');
      if (app.status === 'stopped') verbs.push('start');
      if (settled.includes(app.status)) verbs.push('backup', 'uninstall');
      if (update && settled.includes(app.status)) verbs.push('update');
    }
    add(
      {
        key: info.urn,
        urn: info.urn,
        name: info.name,
        status: app.status,
        detail: info.short_desc,
        icon: <AppLogo urn={info.urn} size={32} alt="" />,
        path,
        versions: update ? { from: info.version ?? '', to: metadata.latestDockerVersion ?? '' } : undefined,
        request: url ? { urn: info.urn, name: info.name, categories: info.categories, launchUrl: url, manageUrl: path } : undefined,
        reason:
          access.restricted && running && !info.no_gui && !url
            ? privateAppAccessMessage(access.apps?.get(info.urn), access.appsPending, access.appsFailed, access.status)
            : undefined,
      },
      'app',
      verbs,
    );
  }
  for (const { key, entry, server, logoUrl, path, request, reason, stale, away } of paired.flatMap((list) => list.apps)) {
    if (!entry.info.available) continue;
    add(
      {
        key,
        urn: entry.info.urn,
        name: entry.info.name,
        status: stale ? 'unknown' : entry.app.status,
        detail: `On ${server.name}${away ? `, which is ${away}` : ''}`,
        icon: <AppLogo urn={entry.info.urn} url={logoUrl} size={32} alt="" />,
        path,
        request,
        reason,
        place: server.name,
      },
      'paired',
      request ? ['manage', 'tab'] : ['manage'],
      server.name,
    );
  }
  for (const entry of docker.data?.apps ?? [])
    add(
      {
        key: `docker:${entry.id}`,
        urn: '',
        name: entry.name,
        status: entry.running ? 'running' : 'stopped',
        detail: `Docker, ${dockerStatus(entry).toLowerCase()}`,
        icon: <IconBrandDocker size={20} aria-hidden="true" />,
        path: `/apps?q=${encodeURIComponent(entry.name)}#${dockerCardId(entry.id)}`,
      },
      'docker',
      ['manage'],
      entry.containers.flatMap(({ name, service, image }) => [name, service, image]).join(' '),
    );
  for (const { id, title, url, description } of links.data?.links ?? [])
    add(
      {
        key: `link:${id}`,
        urn: '',
        name: title,
        status: '',
        detail: description || 'Link',
        icon: <IconExternalLink size={20} aria-hidden="true" />,
        path: url,
      },
      'link',
      [],
      description ?? undefined,
    );
  for (const server of servers.filter(({ local }) => !local))
    add(
      {
        key: `server:${server.id}`,
        urn: '',
        name: server.name,
        status: '',
        detail: 'Paired server',
        icon: <ServerMark id={server.id} className="ask-server-mark" />,
        path: '',
        server: server.id,
      },
      'server',
      [],
    );

  const world: AskWorld = {
    apps,
    places,
    values: operator ? ['disk', 'memory', 'processor', 'temperature', 'address', 'updates', 'uptime'] : ['address'],
    translated: {
      start: [t('APP_ACTION_START')],
      stop: [t('APP_ACTION_STOP')],
      restart: [t('APP_ACTION_RESTART')],
      update: [t('APP_ACTION_UPDATE')],
      uninstall: [t('APP_ACTION_REMOVE')],
      backup: [t('APP_BACKUP_SUBMIT')],
    },
  };
  return {
    world,
    known,
    settings,
    sections,
    pending: installed.isPending,
    failed: installed.isError ? () => void installed.refetch() : undefined,
  };
}
