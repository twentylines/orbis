import { AppPicture } from '@/components/app-logo/app-logo';
import {
  IconApps,
  IconBuildingStore,
  IconGauge,
  IconHome,
  IconLogout,
  IconActivity,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSun,
} from '@tabler/icons-react';
import { memo } from 'react';
import { useOwnTheme } from '@/modules/themes/active-look';
import type { Stop } from './lane-model';
import { greeting, longDate, shapeLabel, size, time, whyLabel } from './lane-words';

const ARM =
  'M32.19 27C31.93 26.82 31.25 26.2 30.65 25.92C30.06 25.65 29.34 25.44 28.61 25.37C27.87 25.31 27.03 25.34 26.23 25.54C25.42 25.73 24.55 26.05 23.76 26.53C22.97 27.01 22.17 27.64 21.49 28.39C20.81 29.15 20.17 30.07 19.7 31.07C19.23 32.08 18.85 33.24 18.66 34.43C18.48 35.63 18.44 36.95 18.6 38.24C18.77 39.54 19.12 40.91 19.68 42.2C20.23 43.49 20.99 44.81 21.94 45.98C22.89 47.15 24.05 48.28 25.36 49.21C26.67 50.14 28.19 50.96 29.79 51.54C31.39 52.12 33.18 52.54 34.98 52.68C36.78 52.81 38.71 52.74 40.58 52.38C42.45 52.02 44.4 51.4 46.2 50.52C48 49.63 49.8 48.47 51.38 47.08C52.96 45.69 54.47 44.01 55.69 42.17C56.91 40.33 58.2 37.06 58.7 36.03';

export function OrbisMark({ size: px, width = 3.4 }: { size: number; width?: number }) {
  return (
    <svg className="ml-orbis" viewBox="0 0 64 64" width={px} height={px} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round">
        {[0, 120, 240].map((turn) => (
          <path key={turn} d={ARM} transform={`rotate(${turn} 32 32)`} />
        ))}
      </g>
      <circle cx="32" cy="32" r="5" fill="currentColor" />
    </svg>
  );
}

/** The vanishing point: the Orbis galaxy drawn in dots. */
export function Galaxy({ size: px }: { size: number }) {
  return (
    <svg className="ml-galaxy" viewBox="0 0 64 64" width={px} height={px} aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeDasharray="0 2.3">
        {[0, 120, 240].map((turn) => (
          <path key={turn} d={ARM} transform={`rotate(${turn} 32 32)`} />
        ))}
      </g>
      <circle cx="32" cy="32" r="3.2" fill="currentColor" />
      <circle cx="20" cy="11" r=".7" fill="currentColor" />
      <circle cx="52" cy="24" r=".9" fill="currentColor" />
      <circle cx="39" cy="55" r=".6" fill="currentColor" />
    </svg>
  );
}

export type ShotApp = { urn: string; state?: 'faded' | 'saved' | 'incomplete' | 'ghost' };
export type ShotProps = {
  stop: Stop;
  apps: ShotApp[];
  phone: boolean;
  line: boolean;
  scope: string | null;
  serverName: string;
  appName: (urn: string) => string;
  appIcon: (urn: string) => string;
};

function Tile({ app, line, appName, appIcon }: { app: ShotApp; line: boolean; appName: ShotProps['appName']; appIcon: ShotProps['appIcon'] }) {
  const name = appName(app.urn);
  return (
    <span className="ml-s-app" data-state={app.state}>
      {app.state === 'ghost' ? (
        <span className="ml-s-icon ml-s-hole" />
      ) : line ? (
        <span className="ml-s-icon ml-s-letter">{name.slice(0, 1)}</span>
      ) : (
        <AppPicture className="ml-s-icon" src={appIcon(app.urn)} draggable={false} decoding="async" />
      )}
      {app.state === 'incomplete' ? <i className="ml-s-badge">!</i> : null}
      <b>{name}</b>
    </span>
  );
}

const dock = [
  [IconHome, 'Home'],
  [IconApps, 'Apps'],
  [IconBuildingStore, 'Store'],
  [IconGauge, 'Monitor'],
  [IconRefresh, 'Updates'],
  [IconSettings, 'Settings'],
] as const;

/** One moment, drawn as the Orbis desktop it was: bar, dock and the apps it held. Past wallpapers are not kept, so it is today's. */
export const LaneShot = memo(function LaneShot({ stop, apps, phone, line, scope, serverName, appName, appIcon }: ShotProps) {
  // The bar and dock of Orbis were never on the desktop of a theme.
  const bars = !useOwnTheme();
  const at = stop.kind === 'moment' ? stop.moment.at : Date.now();
  const iconSize = phone ? 18 : 20;
  const scoped = scope && stop.kind === 'moment' ? stop.moment.apps.find(({ urn }) => urn === scope) : undefined;
  return (
    <div className="ml-shot" data-line={line ? '' : undefined} data-phone={phone ? '' : undefined}>
      {line ? null : <span className="ml-s-wall" />}
      {bars ? (
        <div className="ml-s-bar">
          <span className="ml-s-brand">
            <OrbisMark size={phone ? 22 : 26} />
            {phone ? null : <b>Orbis</b>}
            {phone ? null : <span className="ml-s-sep" />}
            <span>{serverName}</span>
          </span>
          {phone ? null : <span className="ml-s-page">{scoped ? appName(scope as string) : 'Home'}</span>}
          <span className="ml-s-space" />
          {phone ? null : (
            <>
              <i>
                <IconSun size={iconSize} />
              </i>
              <i>
                <IconActivity size={iconSize} />
              </i>
            </>
          )}
          <span className="ml-s-search">
            <IconSearch size={iconSize} />
            {phone ? null : <span>Search</span>}
          </span>
          <i>
            <IconLogout size={iconSize} />
          </i>
        </div>
      ) : null}
      <div className="ml-s-body">
        {scoped && stop.kind === 'moment' ? (
          <section part="lane.moment.body" className="ml-s-panel ml-s-one">
            <header>
              {line ? (
                <span className="ml-s-icon ml-s-letter">{appName(scoped.urn).slice(0, 1)}</span>
              ) : (
                <AppPicture className="ml-s-icon" src={appIcon(scoped.urn)} draggable={false} />
              )}
              <span>
                <b>{appName(scoped.urn)}</b>
                <em>
                  {scoped.complete
                    ? stop.shape.whole || stop.shape.cutShort
                      ? 'Saved with the whole server'
                      : 'Saved on its own'
                    : 'Incomplete here'}
                </em>
              </span>
            </header>
            <dl>
              <div>
                <dt>Saved</dt>
                <dd>{time(at)}</dd>
              </div>
              <div>
                <dt>Why</dt>
                <dd>{whyLabel(stop.moment, appName)}</dd>
              </div>
            </dl>
          </section>
        ) : (
          <>
            {bars ? <h3 className="ml-s-hi">{greeting(at)}</h3> : null}
            <p className="ml-s-date">{longDate(at)}</p>
            <section part="lane.moment.body" className="ml-s-panel ml-s-apps">
              <header>
                <b>Applications</b>
                <span className="ml-s-chip">{apps.filter(({ state }) => state !== 'ghost' && state !== 'faded').length} saved</span>
              </header>
              <div className="ml-s-grid">
                {apps.slice(0, phone ? 16 : 24).map((app) => (
                  <Tile key={app.urn} app={app} line={line} appName={appName} appIcon={appIcon} />
                ))}
              </div>
            </section>
            {phone || stop.kind !== 'moment' ? null : (
              <section part="lane.moment.body" className="ml-s-panel ml-s-facts">
                <header>
                  <b>This moment</b>
                </header>
                <dl>
                  <div>
                    <dt>Saved</dt>
                    <dd>{time(at)}</dd>
                  </div>
                  <div>
                    <dt>Why</dt>
                    <dd>{whyLabel(stop.moment, appName)}</dd>
                  </div>
                  <div>
                    <dt>Holds</dt>
                    <dd>{shapeLabel(stop.shape, appName)}</dd>
                  </div>
                  {stop.moment.addedBytes === null ? null : (
                    <div>
                      <dt>Added</dt>
                      <dd>{size(stop.moment.addedBytes)}</dd>
                    </div>
                  )}
                </dl>
              </section>
            )}
          </>
        )}
      </div>
      {bars ? (
        <div className="ml-s-dock">
          {(phone ? dock.filter(([, name]) => name !== 'Monitor') : dock).map(([Icon, name], position) => (
            <span key={name} data-on={(scoped ? position === 1 : position === 0) ? '' : undefined}>
              <Icon size={phone ? 22 : 20} />
              {phone ? null : <b>{name}</b>}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
});
