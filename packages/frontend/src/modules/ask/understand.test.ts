import { describe, expect, it } from 'bun:test';
import german from '../../../../backend/src/modules/i18n/translations/de-DE.json';
import { askPlaces } from './places';
import { type AskApp, type AskWorld, type Meaning, understand, type Verb } from './understand';

const running: Verb[] = ['stop', 'restart', 'backup', 'logs', 'tab', 'manage', 'uninstall'];
const app = (name: string, verbs = running, kind: AskApp['kind'] = 'app', words = ''): AskApp => ({ key: name, name, verbs, kind, words });
const world: AskWorld = {
  apps: [
    app('Jellyfin'),
    app('Immich', [...running, 'update']),
    app('Nextcloud', [...running, 'update']),
    app('Vaultwarden'),
    app('Home Assistant'),
    app('Pi-hole'),
    app('Uptime Kuma'),
    app('Paperless-ngx', ['start', 'logs', 'manage', 'uninstall']),
    app('Media stack', ['manage'], 'docker', 'sonarr radarr linuxserver'),
    app('Router', ['tab'], 'link'),
    app('Hades', ['manage'], 'server'),
  ],
  places: askPlaces({ operator: true, advanced: true, http: false }).places,
  values: ['disk', 'memory', 'processor', 'temperature', 'address', 'updates', 'uptime'],
};
const inGerman: AskWorld = {
  ...world,
  translated: {
    start: [german.APP_ACTION_START],
    stop: [german.APP_ACTION_STOP],
    restart: [german.APP_ACTION_RESTART],
    update: [german.APP_ACTION_UPDATE],
    uninstall: [german.APP_ACTION_REMOVE],
    backup: [german.APP_BACKUP_SUBMIT],
  },
};
const name = (meaning: Meaning | undefined) => {
  if (!meaning) return 'nothing';
  if (meaning.kind === 'app') return `${meaning.app.name}${meaning.state ? ' state' : ''}`;
  if (meaning.kind === 'do') return `${meaning.verb} ${meaning.app.name}`;
  if (meaning.kind === 'value') return `value ${meaning.value}`;
  if (meaning.kind === 'place') return `place ${meaning.place.key}`;
  return meaning.kind === 'store' ? `store ${meaning.query}` : meaning.kind;
};
const first = (text: string, known = world) => {
  const { found, asks } = understand(text, known);
  return asks ? 'ask' : name(found[0]);
};

const phrases: [string, string][] = [
  ['jellyfin', 'Jellyfin'],
  ['jelly', 'Jellyfin'],
  ['jelyfin', 'Jellyfin'],
  ['jellifyn', 'Jellyfin'],
  ['next cloud', 'Nextcloud'],
  ['nextcluod', 'Nextcloud'],
  ['open nextcloud', 'Nextcloud'],
  ['home assistant', 'Home Assistant'],
  ['homeassistant', 'Home Assistant'],
  ['assistant', 'Home Assistant'],
  ['pihole', 'Pi-hole'],
  ['pi hole', 'Pi-hole'],
  ['uptime kuma', 'Uptime Kuma'],
  ['kuma', 'Uptime Kuma'],
  ['paperless', 'Paperless-ngx'],
  ['vault', 'Vaultwarden'],
  ['router', 'Router'],
  ['media stack', 'Media stack'],
  ['radarr', 'Media stack'],
  ['hades', 'Hades'],
  ['restrt jelly', 'restart Jellyfin'],
  ['restart jellyfin', 'restart Jellyfin'],
  ['jellyfin restart', 'restart Jellyfin'],
  ['please restart jellyfin', 'restart Jellyfin'],
  ['can you reboot immich', 'restart Immich'],
  ['reboot immich', 'restart Immich'],
  ['stop vaultwarden', 'stop Vaultwarden'],
  ['turn off jellyfin', 'stop Jellyfin'],
  ['switch jellyfin off', 'stop Jellyfin'],
  ['shut down immich', 'stop Immich'],
  ['start paperless', 'start Paperless-ngx'],
  ['turn on paperless', 'start Paperless-ngx'],
  ['start jellyfin', 'Jellyfin'],
  ['update immich', 'update Immich'],
  ['upgrade next cloud', 'update Nextcloud'],
  ['updte immich', 'update Immich'],
  ['logs home assistant', 'logs Home Assistant'],
  ['show me the logs of jellyfin', 'logs Jellyfin'],
  ['jellyfin errors', 'logs Jellyfin'],
  ['back up nextcloud', 'backup Nextcloud'],
  ['backup nextcloud', 'backup Nextcloud'],
  ['open immich in a new tab', 'tab Immich'],
  ['open jellyfin in the browser', 'tab Jellyfin'],
  ['uninstall pihole', 'uninstall Pi-hole'],
  ['remove pi hole', 'uninstall Pi-hole'],
  ['jellyfin settings', 'manage Jellyfin'],
  ['configure immich', 'manage Immich'],
  ['update all', 'update-all'],
  ['update everything', 'update-all'],
  ['update all apps', 'update-all'],
  ['is nextcloud running', 'Nextcloud state'],
  ['jellyfin status', 'Jellyfin state'],
  ['is jellyfin up', 'Jellyfin state'],
  ['is home assistant online', 'Home Assistant state'],
  ['how much space is left', 'value disk'],
  ['disk', 'value disk'],
  ['free space', 'value disk'],
  ['is the disk full', 'value disk'],
  ['storage', 'value disk'],
  ['ram', 'value memory'],
  ['how much memory is free', 'value memory'],
  ['cpu', 'value processor'],
  ['cpu load', 'value processor'],
  ['is the server slow', 'value processor'],
  ['temperature', 'value temperature'],
  ['how hot is it', 'value temperature'],
  ['whats my ip', 'value address'],
  ["what's the ip address", 'value address'],
  ['server address', 'value address'],
  ['are there updates', 'value updates'],
  ['which apps are outdated', 'value updates'],
  ['server uptime', 'value uptime'],
  ['uptime', 'Uptime Kuma'],
  ['updates', 'value updates'],
  ['settings', 'place /settings'],
  ['store', 'place /app-store'],
  ['home', 'place /dashboard'],
  ['monitor', 'place /monitor'],
  ['dark mode', 'place dark-mode'],
  ['night mode', 'place dark-mode'],
  ['turn on dark mode', 'place dark-mode'],
  ['light theme', 'place light-mode'],
  ['wallpaper', 'place wallpaper'],
  ['change my password', 'place password'],
  ['how do i change my password', 'place password'],
  ['2fa', 'place two-factor'],
  ['two factor', 'place two-factor'],
  ['time zone', 'place time-zone'],
  ['text size', 'place text-size'],
  ['https port', 'place https-port'],
  ['backups', 'place server-backups'],
  ['create backup', 'place server-backups'],
  ['restore a backup', 'place restore-backup'],
  ['pair a server', 'place cluster-pairing'],
  ['passkey', 'place passkeys'],
  ['system logs', 'place system-logs'],
  ['guest dashboard', 'place guest-dashboard'],
  ['install grafana', 'store grafana'],
  ['grafana', 'store grafana'],
  ['get navidrome', 'store navidrome'],
  ['how do i add an app', 'place /app-store'],
  ['update', 'value updates'],
  ['whats new', 'place /updates'],
  ['restart', 'restart Jellyfin'],
  ['restart the server', 'place sentinel-recovery'],
  ['make a backup', 'place server-backups'],
  ['delete old backups', 'place server-backups'],
  ['accent color', 'place accent-colour'],
  ['j', 'Jellyfin'],
  ['a', 'place /apps'],
  ['is it slow', 'value processor'],
  ['why is immich slow', 'ask'],
  ['why did jellyfin stop last night', 'ask'],
  ['make me a widget for the weather', 'ask'],
  ['explain what vaultwarden does', 'ask'],
  ['compare immich and nextcloud', 'ask'],
  ['my films do not play on the tv anymore', 'ask'],
  ['which photo app should i use', 'ask'],
  ['write a compose file for minecraft', 'ask'],
  ['', 'nothing'],
];
const germanPhrases: [string, string][] = [
  ['jellyfin neu starten', 'restart Jellyfin'],
  ['immich aktualisieren', 'update Immich'],
  ['vaultwarden anhalten', 'stop Vaultwarden'],
  ['paperless starten', 'start Paperless-ngx'],
  ['pihole entfernen', 'uninstall Pi-hole'],
  ['nextcloud backup', 'backup Nextcloud'],
  ['läuft nextcloud', 'Nextcloud state'],
  ['wie viel speicherplatz ist frei', 'value disk'],
  ['arbeitsspeicher', 'value memory'],
  ['temperatur', 'value temperature'],
  ['passwort', 'place password'],
  ['passwort ändern', 'place password'],
  ['dunkelmodus', 'place dark-mode'],
  ['warum ist immich langsam', 'ask'],
];

describe('what a sentence means to Orbis', () => {
  it.each(phrases)('%s is %s', (text, expected) => expect(first(text)).toBe(expected));
  it.each(germanPhrases)('%s is %s', (text, expected) => expect(first(text, inGerman)).toBe(expected));

  it('offers what fits one app, and nothing that this app cannot do', () => {
    expect(understand('jellyfin', world).found.map(name)).toEqual(['Jellyfin', 'restart Jellyfin', 'logs Jellyfin', 'manage Jellyfin']);
    expect(understand('restart paperless', world).found.map(name)).toEqual(['Paperless-ngx']);
  });

  it('puts what an app can do before its copies on other servers', () => {
    const copy = { ...app('Jellyfin'), key: 'other/jellyfin', verbs: [] };
    expect(understand('jellyfin', { ...world, apps: [...world.apps, copy] }).found.map(name)).toEqual([
      'Jellyfin',
      'restart Jellyfin',
      'logs Jellyfin',
      'manage Jellyfin',
      'Jellyfin',
    ]);
  });

  it('answers with a reading and at most the page about it', () => {
    expect(understand('how much space is left', world).found.length).toBeLessThanOrEqual(2);
  });

  it('keeps what else was meant within reach', () => {
    expect(understand('uptime', world).found.map(name)).toContain('value uptime');
    expect(understand('updates', world).found.map(name)).toContain('place /updates');
    expect(understand('cpu', world).found.map(name)).toContain('place /monitor?section=performance&metric=cpu#telemetry-cpu-title');
  });

  it('never offers an action for a question about the past', () => {
    expect(understand('why did jellyfin stop', world).found.map(name)).toEqual(['Jellyfin state']);
  });

  it('offers an action for each of a few equal names, but not for many', () => {
    const many = { ...world, apps: ['Photo one', 'Photo two', 'Photo three', 'Photo four', 'Photo five'].map((one) => app(one)) };
    expect(understand('stop photo', { ...many, apps: many.apps.slice(0, 2) }).found.map(name)).toEqual([
      'stop Photo one',
      'stop Photo two',
      'Photo one',
      'Photo two',
    ]);
    expect(understand('stop photo', many).found.map(name)[0]).toBe('Photo five');
  });

  it('stays quick with a long text and many apps', () => {
    const many = { ...world, apps: Array.from({ length: 300 }, (_, index) => app(`Application number ${index}`)) };
    const from = performance.now();
    understand('x'.repeat(100_000), many);
    understand('restart some application with a very long name that nobody has and more words '.repeat(20), many);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});
