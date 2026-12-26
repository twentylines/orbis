import { IconArrowNarrowRight } from '@tabler/icons-react';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import { type ColourPreset, colourPresets, type PaletteKey, type PaletteMode, paletteKeys } from '@runtipi/common/schemas/colour-palette';
import { paletteLabels } from '@runtipi/common/schemas/colour-presets';
import { drawnWindow, type LookChange, type WallpaperView } from '@runtipi/common/schemas/look-change';
import { type CSSProperties, type ReactNode, useContext, useEffect, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { LookTile } from '@/components/ui/LookTile/LookTile';
import { DesktopPreferencesContext } from '@/desktop/preferences-context';
import { wallpaperUrl } from '@/desktop/wallpaper-cache';
import { presetLabels, presetWallpaperPreviews, resolveWallpaperKey, type WallpaperChoice } from '@/desktop/wallpaper-presets';
import './ask-preview.css';

const listed = ['background', 'surface', 'raised', 'text', 'muted', 'border'] as const satisfies PaletteKey[];
const modeNames = { light: 'Light', dark: 'Dark' };

/** The picture starts as it is now and turns into what it will be. */
function useArrival() {
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArrived(true), 700);
    return () => window.clearTimeout(timer);
  }, []);
  return arrived;
}

const Swatch = ({ before, after }: { before: string; after: string }) => (
  <i className="ask-change" aria-hidden="true">
    <i style={{ background: before }} />
    <i style={{ background: after }} />
  </i>
);

function palettesOf({ before, after }: NonNullable<LookChange['colours']>) {
  const modes = (['light', 'dark'] as PaletteMode[]).flatMap((mode) => {
    const next = after.modes[mode];
    // A look that has one mode only shows it by day and by night.
    return next ? [{ mode, before: before.modes[mode] ?? before.modes.light ?? before.modes.dark ?? next, after: next }] : [];
  });
  const changed = modes.filter(({ before, after }) => paletteKeys.some((key) => before[key] !== after[key]));
  return changed.length ? changed : modes;
}

function ColourPreview({ colours, folded }: { colours: NonNullable<LookChange['colours']>; folded: boolean }) {
  const arrived = useArrival();
  const modes = palettesOf(colours);
  if (folded)
    return (
      <div className="ask-strips">
        {modes.map(({ mode, after }) => (
          <span key={mode} role="img" aria-label={modeNames[mode]}>
            {[...listed, 'accent' as const].map((name) => (
              <i key={name} style={{ background: after[name] }} />
            ))}
          </span>
        ))}
      </div>
    );
  return (
    <div className="ask-palette" data-modes={modes.length}>
      {modes.map(({ mode, before, after }) => (
        <figure key={mode}>
          <LookTile palette={arrived ? after : before} wallpaper={(arrived ? colours.after : colours.before).wallpaper?.url} />
          <figcaption>
            <b>{modeNames[mode]}</b>
            <span>{paletteLabels.accent}</span>
            <Swatch before={before.accent} after={after.accent} />
          </figcaption>
          <ul>
            {listed.map((name) => (
              <li key={name} aria-label={`${paletteLabels[name]}: ${before[name]} becomes ${after[name]}`}>
                <Swatch before={before[name]} after={after[name]} />
                {paletteLabels[name]}
              </li>
            ))}
          </ul>
        </figure>
      ))}
    </div>
  );
}

const Changed = ({ before, after }: { before?: string | undefined; after: string }) =>
  before === undefined || before === after ? (
    <b>{after}</b>
  ) : (
    <>
      <del>{before}</del> <IconArrowNarrowRight size={18} className="ask-to" aria-hidden="true" />
      <span className="visually-hidden">to</span> <ins>{after}</ins>
    </>
  );

const Beside = ({ picture, rows }: { picture: ReactNode; rows: { label: string; value: ReactNode }[] }) => (
  <div className="ask-beside">
    {picture}
    <dl>
      {rows.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  </div>
);

type Window = NonNullable<ReturnType<typeof drawnWindow>>;
type Bounds = Window['after'];
/** The screen from above: where the window is now, and where it will be. */
function WindowPreview({ window: { app, before, after, screen } }: { window: Window }) {
  const arrived = useArrival();
  const part = ({ x, y, width, height }: Bounds) => ({
    left: `${(x / screen.width) * 100}%`,
    top: `${(y / screen.height) * 100}%`,
    width: `${(width / screen.width) * 100}%`,
    height: `${(height / screen.height) * 100}%`,
  });
  const isFull = ({ width, height }: Bounds) => width >= screen.width && height >= screen.height;
  const where = ({ x, width }: Bounds) => {
    const middle = (x + width / 2) / screen.width;
    return middle < 0.4 ? 'Left' : middle > 0.6 ? 'Right' : 'Middle';
  };
  const size = (bounds: Bounds) => (isFull(bounds) ? 'Full size' : `${bounds.width} × ${bounds.height}`);
  return (
    <Beside
      picture={
        <div className="ask-map" style={{ aspectRatio: `${screen.width} / ${screen.height}` }} aria-hidden="true">
          <i data-bar="top" />
          <i data-bar="bottom" />
          <i data-window="after" style={part(arrived || !before ? after : before)}>
            {app ? <AppLogo urn={app} size={28} alt="" /> : null}
          </i>
          {before ? <i data-window="before" style={part(before)} /> : null}
        </div>
      }
      rows={[
        { label: 'Size', value: <Changed before={before && size(before)} after={size(after)} /> },
        { label: 'Place', value: <Changed before={before && where(before)} after={where(after)} /> },
      ]}
    />
  );
}

type Picture = { name: string; url: string; tint?: string | undefined };
const isBuiltIn = (picture: string): picture is ColourPreset => colourPresets.some((preset) => preset === picture);
function pictureOf({ picture, image, shown, tint }: WallpaperView, saved: WallpaperChoice | undefined): Picture {
  if (picture === 'uploaded') return { name: 'Your picture', url: wallpaperUrl(image ?? '') };
  if (isBuiltIn(picture)) return { name: presetLabels[picture], url: presetWallpaperPreviews[picture] };
  if (shown) return { name: tint ? 'In the new colours' : presetLabels[shown], url: presetWallpaperPreviews[shown], tint };
  const key = saved && resolveWallpaperKey({ ...saved, wallpaperMode: 'theme' }).replace('theme-', '');
  const preset = key && isBuiltIn(key) ? key : 'graphite';
  return { name: presetLabels[preset], url: presetWallpaperPreviews[preset] };
}
const laid = ({ fit, x, y, blur }: WallpaperView): CSSProperties => ({
  objectFit: fit,
  objectPosition: `${x}% ${y}%`,
  ...(blur && { filter: `blur(${blur / 5}px)` }),
});
const Screen = ({ name, url, tint, view, label, credit }: Picture & { view?: WallpaperView | undefined; label: string; credit?: ReactNode }) => (
  <figure className="ask-screen" data-side={label.toLowerCase()}>
    <div className="ask-map" data-picture="" aria-hidden="true">
      <img src={url} alt="" style={view && laid(view)} />
      {tint ? <i data-tint="" style={{ background: tint }} /> : null}
      {view?.dim ? <i data-dim="" style={{ opacity: view.dim / 100 }} /> : null}
      <i data-bar="top" />
      <i data-bar="bottom" />
    </div>
    <figcaption>
      <small>{label}</small>
      <b>{name}</b>
      {credit ? <small>{credit}</small> : null}
    </figcaption>
  </figure>
);
const Screens = ({ children }: { children: ReactNode }) => <div className="ask-screens">{children}</div>;
function WallpaperPreview({
  change: { before, after },
  photo,
}: {
  change: NonNullable<LookChange['wallpaper']>;
  photo?: LookChange['photo'] | undefined;
}) {
  const saved = useContext(DesktopPreferencesContext)?.preferences;
  const is = photo ? { name: photo.title, url: wallpaperUrl(photo.image) } : pictureOf(after, saved);
  return (
    <Screens>
      <Screen {...pictureOf(before, saved)} view={before} label="Now" />
      <Screen
        {...is}
        view={after}
        label="New"
        credit={
          photo ? (
            <a href={photo.source} target="_blank" rel="noopener noreferrer">
              {photo.author}, {photo.licence}
            </a>
          ) : undefined
        }
      />
    </Screens>
  );
}

/** What can be drawn of a change. Everything else stays in words. */
export const hasPreview = (look: LookChange | undefined) =>
  Boolean(look && (look.photo || look.colours || look.wallpaper || drawnWindow(look.windows)));

export function ApprovalPreview({ look, state }: { look: LookChange; state: AssistantAction['state'] }) {
  const { colours, wallpaper, windows, photo } = look;
  if (state === 'running' || state === 'done') return colours ? <ColourPreview colours={colours} folded /> : null;
  if (state !== 'waiting') return null;
  const window = drawnWindow(windows);
  return (
    <>
      {colours ? <ColourPreview colours={colours} folded={false} /> : null}
      {window ? <WindowPreview window={window} /> : null}
      {wallpaper ? (
        <WallpaperPreview change={wallpaper} photo={photo} />
      ) : photo ? (
        <Beside
          picture={
            <div className="ask-map">
              <img src={wallpaperUrl(photo.image)} alt={photo.title} />
            </div>
          }
          rows={[
            { label: 'Wallpaper', value: <b>{photo.title}</b> },
            { label: 'Photo by', value: photo.author },
            {
              label: photo.licence,
              value: (
                <a href={photo.source} target="_blank" rel="noopener noreferrer">
                  Wikimedia Commons
                </a>
              ),
            },
          ]}
        />
      ) : null}
    </>
  );
}
