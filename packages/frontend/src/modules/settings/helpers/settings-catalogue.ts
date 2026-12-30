import type { LookPart } from '@runtipi/common/schemas/theme/decides';
import { createSearchMatcher, normaliseSearch } from '@runtipi/common/search';
import { MEMORY_LANE } from '@/modules/memory-lane/memory-lane-name';
export const settingsSections = [
  { id: 'general', label: 'General', detail: 'Name, time zone and apps' },
  { id: 'customise', label: 'Customisation', detail: 'Colours and workspace' },
  { id: 'https', label: 'Network', detail: 'Addresses, HTTPS and ports' },
  { id: 'security', label: 'Security', detail: 'Sign-in, devices and visitors' },
  { id: 'store', label: 'Store', detail: 'Sources and app updates' },
  { id: 'updates', label: 'Updates', detail: 'Releases and schedules' },
  { id: 'backups', label: MEMORY_LANE, detail: 'Backups, themes and moving servers' },
  /** Kept for the theme contract. Memory Lane took its place, so it is never offered. */
  { id: 'time-machine', label: 'Time Machine', detail: 'Saved restore points' },
  { id: 'cluster', label: 'Cluster', detail: 'Paired servers and sync' },
  { id: 'integrations', label: 'Integrations', detail: 'AI, GitHub, Tailscale and Docker' },
  { id: 'logs', label: 'Logs', detail: 'Server diagnostics' },
  { id: 'about', label: 'About', detail: 'Software and hardware' },
] as const;
export type SettingsSection = (typeof settingsSections)[number]['id'];
export type SettingsAccess = {
  operator: boolean;
  advanced?: boolean;
  http?: boolean;
  tailscale?: boolean;
  ssh?: boolean;
  decided?: ReadonlySet<LookPart>;
};
export type SettingEntry = {
  id: string;
  /** What a theme can take over so that this setting changes nothing. It is not offered then. */
  look: 'every' | LookPart | readonly LookPart[];
  label: string;
  section: SettingsSection;
  anchor: string;
  aliases: string;
  operator?: boolean;
  advanced?: boolean;
  httpOnly?: boolean;
  tailscaleOnly?: boolean;
  sshOnly?: boolean;
  focus?: string;
  exactAliases?: readonly string[];
  controlLabel?: string;
  fallbackControlLabel?: string;
  review?: { id: 'reset-orbis' | 'reset-appearance' | 'create-backup' | 'restore-backup'; label: string };
};
export function resolveSettingsSection(value: string | null): SettingsSection {
  const aliases: Record<string, SettingsSection> = {
    appearance: 'customise',
    settings: 'general',
    appstores: 'store',
    backup: 'backups',
    'memory-lane': 'backups',
    network: 'https',
  };
  return (
    settingsSections.find((section) => section.id === value)?.id ?? (value && Object.hasOwn(aliases, value) ? aliases[value] : undefined) ?? 'general'
  );
}

export const settingsCatalogue: readonly SettingEntry[] = [
  {
    id: 'system-reset',
    look: 'every',
    label: 'Reset options',
    section: 'about',
    anchor: 'setting-system-reset',
    aliases: 'reset orbis erase data apps preferences onboarding setup accounts settings',
    operator: true,
    review: { id: 'reset-orbis', label: 'Reset' },
  },
  {
    id: 'server-name',
    look: 'every',
    label: 'Server name',
    section: 'general',
    anchor: 'desktop-server-name',
    aliases: 'servername rename display name hostname workspace',
  },
  {
    id: 'time-format',
    look: 'every',
    label: 'Time format',
    section: 'general',
    anchor: 'setting-time-format',
    aliases: 'clock 12 hour 24 hour am pm',
  },
  {
    id: 'weather',
    look: 'every',
    label: 'Weather',
    section: 'general',
    anchor: 'setting-weather',
    aliases: 'location place city temperature celsius fahrenheit forecast menu bar dots',
  },
  {
    id: 'colour-mode',
    look: 'mode',
    label: 'Colour mode',
    section: 'customise',
    anchor: 'appearance-mode',
    aliases: 'color theme system appearance',
  },
  {
    id: 'dark-mode',
    look: 'mode',
    label: 'Dark mode',
    section: 'customise',
    anchor: 'appearance-mode',
    aliases: 'dark night black theme',
    focus: '[data-setting-value="dark"]',
  },
  {
    id: 'oled-dark-mode',
    look: 'palette',
    label: 'OLED',
    section: 'customise',
    anchor: 'appearance-oled',
    aliases: 'oled amoled black display pure dark',
  },
  {
    id: 'light-mode',
    look: 'mode',
    label: 'Light mode',
    section: 'customise',
    anchor: 'appearance-mode',
    aliases: 'light bright white theme',
    focus: '[data-setting-value="light"]',
  },
  {
    id: 'colour-preset',
    look: 'palette',
    label: 'Colour presets',
    section: 'customise',
    anchor: 'appearance-preset',
    aliases: 'color palette frost forest graphite stone ocean blush',
  },
  {
    id: 'theme-packs',
    look: 'every',
    label: 'Theme',
    section: 'customise',
    anchor: 'setting-theme-packs',
    aliases: 'themes packs catalogue fonts typography',
  },
  {
    id: 'text-size',
    look: 'every',
    label: 'Text size',
    section: 'customise',
    anchor: 'appearance-text',
    aliases: 'font scale larger small accessibility zoom',
  },
  {
    id: 'wallpaper',
    look: 'wallpaper',
    label: 'Wallpaper',
    section: 'customise',
    anchor: 'appearance-wallpaper',
    aliases: 'background image photo upload custom picture',
  },
  {
    id: 'wallpaper-dim',
    look: 'wallpaper',
    label: 'Dim wallpaper',
    section: 'customise',
    anchor: 'appearance-wallpaper',
    aliases: 'wallpaper dim darkness brightness',
    controlLabel: 'Dim',
    fallbackControlLabel: 'Match the colour preset',
  },
  {
    id: 'wallpaper-blur',
    look: 'wallpaper',
    label: 'Wallpaper blur',
    section: 'customise',
    anchor: 'appearance-wallpaper',
    aliases: 'wallpaper blur background',
    controlLabel: 'Blur',
    fallbackControlLabel: 'Match the colour preset',
  },
  {
    id: 'auto-colours',
    look: 'palette',
    label: 'Colours from the wallpaper',
    section: 'customise',
    anchor: 'appearance-colours',
    aliases: 'auto automatic wallpaper colour theme accent',
  },
  {
    id: 'theme-colour',
    look: 'palette',
    label: 'Edit colours',
    section: 'customise',
    anchor: 'appearance-custom-colours',
    aliases: 'color custom hex hue tint own preset theme colour palette',
    focus: '.palette-editor-wells button, [data-colour-takeover]',
  },
  {
    id: 'accent-colour',
    look: 'palette',
    label: 'Main colour',
    section: 'customise',
    anchor: 'appearance-custom-colours',
    aliases: 'color custom hex buttons accent colour',
    focus: '.palette-editor-wells button:nth-of-type(2), [data-colour-takeover]',
  },
  {
    id: 'transparency',
    look: 'glass',
    label: 'Transparency & blur',
    section: 'customise',
    anchor: 'appearance-glass',
    aliases: 'opaque glass translucent opacity material',
  },
  {
    id: 'panel-opacity',
    look: ['glass', 'palette'],
    label: 'Panel opacity',
    section: 'customise',
    anchor: 'appearance-glass',
    aliases: 'panels opacity transparency',
    controlLabel: 'Panel opacity',
  },
  {
    id: 'panel-blur',
    look: ['glass', 'palette'],
    label: 'Panel blur',
    section: 'customise',
    anchor: 'appearance-glass',
    aliases: 'panels blur glass',
    controlLabel: 'Panel blur',
  },
  {
    id: 'menu-style',
    look: 'bars',
    label: 'Menu style',
    section: 'customise',
    anchor: 'appearance-menu-bar',
    aliases: 'dock navigation compact corner button thumb one hand',
  },
  {
    id: 'menu-bar',
    look: 'bars',
    label: 'Menu bar',
    section: 'customise',
    anchor: 'appearance-menu-bar',
    aliases: 'dock navigation auto-hide compact on scroll always expanded',
  },
  {
    id: 'motion',
    look: 'every',
    label: 'Motion',
    section: 'customise',
    anchor: 'appearance-motion',
    aliases: 'animation movement reduced motion accessibility',
  },
  {
    id: 'surfaces',
    look: 'glass',
    label: 'Solid surfaces',
    section: 'customise',
    anchor: 'appearance-glass',
    aliases: 'transparency opaque solid reduce transparency',
  },
  {
    id: 'energy-saving',
    look: 'every',
    label: 'Energy saving',
    section: 'customise',
    anchor: 'appearance-effects',
    aliases: 'performance energy low effects cpu gpu battery',
  },
  {
    id: 'density',
    look: 'spacing',
    label: 'Spacing',
    section: 'customise',
    anchor: 'appearance-density',
    aliases: 'density compact comfortable spacing rows',
  },
  {
    id: 'opening-apps',
    look: 'every',
    label: 'Opening apps',
    section: 'customise',
    anchor: 'app-opening-heading',
    aliases: 'browser tab new tabs window windows layout launcher open app opening mode',
  },
  {
    id: 'customisation-file',
    look: 'every',
    label: 'Export and import settings',
    section: 'backups',
    anchor: 'setting-settings-file',
    aliases: 'settings themes preferences customisation configuration json file export import',
    operator: true,
  },
  {
    id: 'reset-customisation',
    look: 'every',
    label: 'Reset customisation',
    section: 'customise',
    anchor: 'appearance-reset',
    aliases: 'restore defaults appearance reset',
    review: { id: 'reset-appearance', label: 'Reset' },
  },
  {
    id: 'time-zone',
    look: 'every',
    label: 'Time zone',
    section: 'general',
    anchor: 'setting-time-zone',
    aliases: 'timezone clock time region',
    operator: true,
  },
  {
    id: 'local-domain',
    look: 'every',
    label: 'Local domain',
    section: 'https',
    anchor: 'setting-localDomain',
    aliases: 'private dns hostname localdomain address https',
    operator: true,
  },
  {
    id: 'guest-dashboard',
    look: 'every',
    label: 'Guest dashboard',
    section: 'security',
    anchor: 'setting-guestDashboard',
    aliases: 'guest visitors public dashboard access',
    operator: true,
  },
  {
    id: 'advanced-settings',
    look: 'every',
    label: 'Advanced settings',
    section: 'general',
    anchor: 'setting-advancedSettings',
    aliases: 'advanced network ports internal ip listen address app data authentication',
    operator: true,
  },
  {
    id: 'persist-proxy',
    look: 'every',
    label: 'Keep my Traefik files',
    section: 'https',
    anchor: 'setting-persistTraefikConfig',
    aliases: 'persist traefik reverse proxy configuration',
    operator: true,
    advanced: true,
  },
  {
    id: 'http-port',
    look: 'every',
    label: 'HTTP port',
    section: 'https',
    anchor: 'setting-port',
    aliases: 'port network http',
    operator: true,
    advanced: true,
  },
  {
    id: 'https-port',
    look: 'every',
    label: 'HTTPS port',
    section: 'https',
    anchor: 'setting-sslPort',
    aliases: 'ssl secure port https',
    operator: true,
    advanced: true,
  },
  {
    id: 'app-data-path',
    look: 'every',
    label: 'Data folder',
    section: 'general',
    anchor: 'setting-appDataPath',
    aliases: 'app data path storage folder directory',
    operator: true,
  },
  {
    id: 'internal-ip',
    look: 'every',
    label: 'Server address',
    section: 'https',
    anchor: 'setting-internalIp',
    aliases: 'internal ip private address network',
    operator: true,
    advanced: true,
  },
  {
    id: 'listen-ip',
    look: 'every',
    label: 'Listen on',
    section: 'https',
    anchor: 'setting-listenIp',
    aliases: 'listen address bind ip network',
    operator: true,
    advanced: true,
  },
  {
    id: 'external-domain',
    look: 'every',
    label: 'Domain',
    section: 'https',
    anchor: 'setting-domain',
    aliases: 'domain hostname dns external',
    operator: true,
    advanced: true,
  },
  {
    id: 'backup-limit',
    look: 'every',
    label: 'Backups to keep',
    section: 'general',
    anchor: 'setting-maxBackups',
    aliases: 'app backup limit maximum backups retention count',
    operator: true,
    advanced: true,
  },
  {
    id: 'event-timeout',
    look: 'every',
    label: 'Time limit',
    section: 'general',
    anchor: 'setting-eventsTimeout',
    aliases: 'operation timeout events queue minutes',
    operator: true,
    advanced: true,
  },
  {
    id: 'forward-auth',
    look: 'every',
    label: 'Sign-in service',
    section: 'https',
    anchor: 'setting-forwardAuthUrl',
    aliases: 'authentication forward auth url login',
    operator: true,
    advanced: true,
  },
  {
    id: 'trusted-proxies',
    look: 'every',
    label: 'Trusted proxies',
    section: 'https',
    anchor: 'setting-trustedProxyIps',
    aliases: 'reverse proxy trusted ip range cloudflare nginx forwarded',
    operator: true,
    advanced: true,
  },
  {
    id: 'app-update-backups',
    look: 'every',
    label: 'Back up apps before updating',
    section: 'updates',
    anchor: 'setting-app-update-backups',
    aliases: 'automatic application updates backup before updating',
    operator: true,
  },
  {
    id: 'orbis-update-backups',
    look: 'every',
    label: 'Back up before updating Orbis',
    section: 'updates',
    anchor: 'setting-orbis-update-backups',
    aliases: 'memory lane backup before orbis update',
    operator: true,
  },
  {
    id: 'store-app-updates',
    look: 'every',
    label: 'Automatic app updates',
    section: 'updates',
    anchor: 'setting-app-updates',
    aliases: 'auto apps upgrade installed default manual',
    operator: true,
  },
  {
    id: 'store-sources',
    look: 'every',
    label: 'App sources',
    section: 'store',
    anchor: 'setting-store-sources',
    aliases: 'appstores repositories catalogue store add refresh sources',
    operator: true,
  },
  {
    id: 'release-channel',
    look: 'every',
    label: 'Release channel',
    section: 'updates',
    anchor: 'setting-release-channel',
    aliases: 'stable preview nightly beta version release channel',
    operator: true,
  },
  {
    id: 'automatic-updates',
    look: 'every',
    label: 'Automatic Orbis updates',
    section: 'updates',
    anchor: 'setting-orbis-updates',
    aliases: 'autoupdates automatic updates orbis idle schedule',
    operator: true,
  },
  {
    id: 'system-updates',
    look: 'every',
    label: 'System package updates',
    section: 'updates',
    anchor: 'setting-system-updates',
    aliases: 'ubuntu operating system packages apt automatic update',
    operator: true,
  },
  {
    id: 'memory-lane',
    look: 'every',
    label: MEMORY_LANE,
    section: 'backups',
    anchor: 'setting-memory-lane',
    aliases: 'time machine history moments snapshot go back put back restore schedule recovery key backup disk',
    operator: true,
  },
  {
    id: 'server-backups',
    look: 'every',
    exactAliases: ['backup', 'backups'],
    label: 'Server backups',
    section: 'backups',
    anchor: 'setting-memory-lane',
    aliases: 'backup backups old archive export encrypted create download',
    operator: true,
    review: { id: 'create-backup', label: 'Create backup' },
  },
  {
    id: 'restore-backup',
    look: 'every',
    label: 'Restore from a backup file',
    section: 'backups',
    anchor: 'setting-restore-file',
    aliases: 'restore import backup archive upload settings',
    operator: true,
    review: { id: 'restore-backup', label: 'Restore' },
  },
  {
    id: 'server-transfer',
    look: 'every',
    label: 'Move from another server',
    section: 'backups',
    anchor: 'setting-server-transfer',
    aliases: 'transfer move receive import restore orbis nearby',
    operator: true,
  },
  {
    id: 'username',
    look: 'every',
    label: 'Username or email',
    section: 'security',
    anchor: 'setting-username',
    aliases: 'username account email login sign in name',
  },
  {
    id: 'password',
    look: 'every',
    label: 'Password',
    section: 'security',
    anchor: 'setting-password',
    aliases: 'password change account credentials',
  },
  {
    id: 'tailscale',
    look: 'every',
    label: 'Tailscale access',
    section: 'integrations',
    anchor: 'setting-tailscale',
    aliases: 'private dashboard url address network vpn tailnet route serve key expiry',
  },
  {
    id: 'docker-integrations',
    look: 'every',
    label: 'Docker Engine',
    section: 'integrations',
    anchor: 'setting-docker-integrations',
    aliases: 'docker containers images engine daemons host integration tailscale container',
    operator: true,
  },
  {
    id: 'orbis-integration',
    look: 'every',
    label: 'MCP server',
    section: 'integrations',
    anchor: 'setting-orbis-integration',
    aliases: 'orbis mcp other ai apps agent claude codex cursor chatgpt connect key token access',
    operator: true,
  },
  {
    id: 'assistant',
    look: 'every',
    label: 'Orbis Agent',
    section: 'integrations',
    anchor: 'setting-assistant',
    focus: '[role="switch"]:not(:disabled)',
    aliases: 'ai agent agentic assistant chat question conversation claude codex',
    operator: true,
  },
  {
    id: 'https-setup',
    look: 'every',
    label: 'HTTPS',
    section: 'https',
    anchor: 'setting-https-setup',
    aliases: 'https ssl secure local certificate cert trust setup tailscale lock encrypted',
    httpOnly: true,
  },
  {
    id: 'passkeys',
    look: 'every',
    label: 'Passkeys',
    section: 'security',
    anchor: 'setting-passkeys',
    aliases: 'passkey fingerprint touch face biometric login',
  },
  {
    id: 'two-factor',
    look: 'every',
    label: 'Two-factor authentication',
    section: 'security',
    anchor: 'setting-two-factor',
    aliases: 'totp otp 2fa authenticator security code two factor',
  },
  {
    id: 'stay-signed-in',
    look: 'every',
    label: 'Stay signed in',
    section: 'security',
    anchor: 'setting-stay-signed-in',
    aliases: 'session length expire automatic sign out login days remember',
  },
  {
    id: 'signed-in-devices',
    look: 'every',
    label: 'Signed-in devices',
    section: 'security',
    anchor: 'setting-devices',
    aliases: 'sessions sign out other devices logout browsers active locked unlock blocked wrong password',
  },
  {
    id: 'lockdown',
    look: 'every',
    label: 'Lockdown mode',
    section: 'security',
    anchor: 'setting-lockdown',
    aliases: 'lock down brute force failed sign in attempts wrong password limit block everyone',
    operator: true,
  },
  {
    id: 'password-questions',
    look: 'every',
    label: 'Ask for the password',
    section: 'security',
    anchor: 'setting-password-questions',
    aliases: 'confirm password before restore download protect',
    operator: true,
  },
  {
    id: 'ssh',
    look: 'every',
    label: 'SSH',
    section: 'security',
    anchor: 'setting-ssh',
    aliases: 'remote terminal shell console linux login secure shell',
    operator: true,
    sshOnly: true,
  },
  {
    id: 'cluster-pairing',
    look: 'every',
    label: 'Server pairing',
    section: 'cluster',
    anchor: 'setting-cluster-pairing',
    aliases: 'cluster pair join connect add another server number approve',
    operator: true,
  },
  {
    id: 'nearby-visibility',
    look: 'every',
    label: 'Nearby visibility',
    section: 'cluster',
    anchor: 'cluster-nearby',
    aliases: 'nearby discovery discoverable visible servers multicast network',
    operator: true,
  },
  {
    id: 'settings-sync',
    look: 'every',
    label: 'Settings sync',
    section: 'cluster',
    anchor: 'cluster-sync-heading',
    aliases: 'cluster sync automatic receiving consent share settings',
    operator: true,
  },
  {
    id: 'system-logs',
    look: 'every',
    label: 'System logs',
    section: 'logs',
    anchor: 'setting-system-logs',
    aliases: 'logs errors diagnostics terminal',
    operator: true,
  },
  {
    id: 'sentinel-recovery',
    look: 'every',
    label: 'Recovery',
    section: 'about',
    anchor: 'setting-sentinel-recovery',
    aliases: 'sentinel emergency key portal browser console ssh interrupted update',
    operator: true,
  },
  {
    id: 'installed-software',
    look: 'every',
    label: 'Installed software',
    section: 'about',
    anchor: 'about-software-title',
    aliases: 'orbis version build software compatibility license',
  },
  {
    id: 'server-hardware',
    look: 'every',
    label: 'Server hardware',
    section: 'about',
    anchor: 'about-hardware-title',
    aliases: 'hardware cpu memory architecture system model',
  },
];

export function searchSettings(query: string, access: SettingsAccess, limit = 12): SettingEntry[] {
  const needle = normaliseSearch(query.slice(0, 160)).slice(0, 80);
  if (!needle) return [];
  const intent = query.replace(/^(?:please\s+)?(?:change|set|switch|choose|use|adjust)\s+(?:my\s+)?/i, '').replace(/\s+(?:to|for)\s+.*$/i, '');
  const match = createSearchMatcher(intent);
  return settingsCatalogue
    .filter((entry) => entry.id !== 'assistant' && entry.id !== 'orbis-integration' && settingAvailable(entry, access))
    .map((entry, index) => ({
      entry,
      index,
      score: entry.exactAliases?.some((alias) => normaliseSearch(alias) === needle) ? 975 : match(entry.label, entry.aliases),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, Math.max(0, Math.min(20, Math.trunc(limit) || 0)))
    .map(({ entry }) => entry);
}
export const settingsPath = (entry: SettingEntry) => `/settings?tab=${entry.section}&setting=${entry.id}`;
export const settingsReviewPath = (entry: SettingEntry) => `${settingsPath(entry)}${entry.review ? `&action=${entry.review.id}` : ''}`;
const none: ReadonlySet<LookPart> = new Set();
/** False when the theme on the screen decides this itself. */
export const settingApplies = ({ look }: SettingEntry, decided: ReadonlySet<LookPart> = none) =>
  look === 'every' || ![look].flat().some((part) => decided.has(part));
export const settingAvailable = (entry: SettingEntry, access: SettingsAccess) =>
  settingApplies(entry, access.decided) &&
  (!entry.operator || access.operator) &&
  (!entry.advanced || access.advanced) &&
  (!entry.httpOnly || access.http === true) &&
  (!entry.tailscaleOnly || access.tailscale === true) &&
  (!entry.sshOnly || access.ssh === true);

export function retainSettingsSections(previous: ReadonlySet<SettingsSection>, current: SettingsSection): ReadonlySet<SettingsSection> {
  return previous.has(current) ? previous : new Set([...previous, current]);
}

export function settingsLocation(pathname: string, search: string, section: SettingsSection, entry?: SettingEntry) {
  const params = new URLSearchParams(search);
  params.set('tab', section);
  params.delete('action');
  if (entry) params.set('setting', entry.id);
  else params.delete('setting');
  return { pathname, search: `?${params}`, hash: '' };
}
