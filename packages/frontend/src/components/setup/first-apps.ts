import { useQuery } from '@tanstack/react-query';
import { getApp, installApp, searchApps } from '@/api-client';
import { catalogueInstallAllowed, catalogueInstallDefaults, catalogueRequiresDomain } from '@/modules/app/helpers/catalogue-compatibility';
import { installFieldDefault } from '@/modules/app/components/install-form/form-validators';
import type { AppInfo } from '@/types/app.types';

export type FirstApp = { urn: string; name: string; form: Record<string, unknown> };
/** Apps most people know, as the usual stores name them. A number behind a name is another edition of the same app. */
const wellKnown = [
  'jellyfin',
  'immich',
  'homeassistant',
  'home-assistant',
  'adguard',
  'navidrome',
  'audiobookshelf',
  'uptime-kuma',
  'syncthing',
  'mealie',
  'stirling-pdf',
  'actual-budget',
  'freshrss',
  'kavita',
  'memos',
  'filebrowser-quantum',
];
const shown = 12;

/** What an app is installed with when nobody is asked. Nothing for an app that needs an answer first. */
export function unaskedForm(info: AppInfo): Record<string, unknown> | undefined {
  if (!catalogueInstallAllowed(info) || info.force_expose || catalogueRequiresDomain(info)) return;
  const form: Record<string, unknown> = { exposed: false, exposedLocal: false, enableAuth: false, openPort: true };
  for (const original of info.form_fields ?? []) {
    if (original.type === 'random') continue;
    const field = installFieldDefault(original);
    if (field.default !== undefined) form[field.env_variable] = field.default;
    else if (field.required) return;
  }
  return { ...form, ...catalogueInstallDefaults(info) };
}

export function pickWellKnown<T extends { id: string }>(apps: T[]) {
  const found = new Map<string, T>();
  for (const app of apps) {
    const name = app.id.replace(/-\d+$/, '');
    if (!found.has(name) || app.id === name) found.set(name, app);
  }
  return wellKnown.flatMap((name) => found.get(name) ?? []);
}

async function firstApps(signal: AbortSignal): Promise<FirstApp[]> {
  const { data } = await searchApps({ query: { pageSize: 2000 }, signal, throwOnError: true });
  const known = pickWellKnown(data.data.filter((app) => !app.installed && catalogueInstallAllowed(app)));
  const read = async ({ urn }: { urn: string }) => {
    const { data } = await getApp({ path: { urn }, signal, throwOnError: true });
    const form = unaskedForm(data.info);
    return form ? [{ urn, name: data.info.name, form }] : [];
  };
  const answers = await Promise.allSettled(known.map(read));
  return answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : [])).slice(0, shown);
}

export const useFirstApps = (enabled: boolean) =>
  useQuery({
    queryKey: ['setup-first-apps'],
    enabled,
    queryFn: async ({ signal }) => {
      const apps = await firstApps(signal);
      if (!apps.length) throw new Error('The Store is still loading.');
      return apps;
    },
    retry: 8,
    retryDelay: 2500,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });

/** Queues the chosen apps and names the ones that were refused. */
export async function installFirstApps(apps: FirstApp[], accepted: Set<string>) {
  const refused: string[] = [];
  for (const { urn, name, form } of apps) {
    if (accepted.has(urn)) continue;
    try {
      await installApp({ path: { urn }, body: form as Parameters<typeof installApp>[0]['body'], query: { requireNew: true }, throwOnError: true });
      accepted.add(urn);
    } catch {
      refused.push(name);
    }
  }
  return refused;
}
