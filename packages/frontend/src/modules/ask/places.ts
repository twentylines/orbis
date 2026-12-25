import { desktopSearchSections } from '@/desktop/navigation';
import {
  resolveSettingsSection,
  settingAvailable,
  settingsCatalogue,
  type SettingEntry,
  type SettingsAccess,
} from '@/modules/settings/helpers/settings-catalogue';
import type { AskPlace } from './understand';

export type AskSection = (typeof desktopSearchSections)[number];
type Places = { places: AskPlace[]; settings: ReadonlyMap<string, SettingEntry>; sections: ReadonlyMap<string, AskSection> };

const operatorTabs = ['general', 'updates', 'backups', 'cluster', 'logs'];
/** Everyday words that the catalogue does not carry. */
const alsoCalled: Record<string, string> = {
  '/dashboard': 'home desktop start page widgets',
  '/apps': 'my apps installed',
  '/tasks': 'jobs running operations history progress',
  password: 'passwort login pin',
  'dark-mode': 'dunkel dunkelmodus dark theme',
  'light-mode': 'hell hellmodus',
  wallpaper: 'hintergrund hintergrundbild',
  'server-backups': 'backup sicherung sicherungen save whole server',
  'cluster-pairing': 'connect add another server second',
  'two-factor': 'mfa',
  'sentinel-recovery': 'powermenu',
  username: 'users user name',
  'time-zone': 'zeitzone',
  'external-domain': 'internet',
  'menu-bar': 'bottom menu',
};

export function askPlaces(access: SettingsAccess): Places {
  const settings = new Map(
    settingsCatalogue
      .filter((entry) => entry.id !== 'assistant' && entry.id !== 'orbis-integration' && settingAvailable(entry, access))
      .map((entry) => [entry.id, entry]),
  );
  const sections = new Map(
    desktopSearchSections
      .filter(
        ({ path }) =>
          !path.startsWith('/settings?tab=') ||
          access.operator ||
          !operatorTabs.includes(resolveSettingsSection(new URLSearchParams(path.split('?')[1]).get('tab'))),
      )
      .map((section) => [section.path, section]),
  );
  return {
    settings,
    sections,
    places: [
      ...[...settings.values()].map(
        ({ id, label, aliases, exactAliases }): AskPlace => ({
          key: id,
          label,
          words: `${aliases} ${alsoCalled[id] ?? ''}`,
          kind: 'setting',
          exact: exactAliases,
        }),
      ),
      ...[...sections.values()].map(
        ({ path, label, dockLabel, keywords }): AskPlace => ({
          key: path,
          label,
          words: `${keywords} ${alsoCalled[path] ?? ''}`,
          kind: 'page',
          exact: dockLabel ? [dockLabel] : undefined,
        }),
      ),
    ],
  };
}
