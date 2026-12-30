import type { GetInstalledAppsResponse } from '@/api-client/types.gen';

type InstalledApp = GetInstalledAppsResponse['installed'][number];
export const isAppUpdateAvailable = ({ app, metadata }: InstalledApp) =>
  Number(app.version) < Number(metadata.latestVersion) && app.ignoredVersion !== metadata.latestVersion;
