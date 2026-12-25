import type { Message } from '@runtipi/common/schemas/theme/messages';
import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { sampleScope } from '@runtipi/common/schemas/widget-preview';
import type { WidgetContent } from '@runtipi/common/schemas/widgets';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { ThemeFrame } from '@/modules/themes/theme-frame';
import { usable, useInstalledThemes, useShownTheme } from '@/modules/themes/library/themes-api';
import { useThemeName } from './widget-data';
import { WidgetView } from './widget-view';

export const sizeNames = { bar: 'Bar', small: 'Small', medium: 'Medium', large: 'Large' } as const;

type Drawable = { content: WidgetContent; assets: (path: string) => string | undefined };
/** A widget in its sizes, with made-up values. Nothing is asked for it. */
export function WidgetPreview({ content, assets, sizes = content.manifest.sizes }: Drawable & { sizes?: WidgetSize[] }) {
  const [now] = useState(() => Date.now());
  const theme = useThemeName();
  const shown = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState('');
  const drawn = sizes.join(' ');
  // biome-ignore lint/correctness/useExhaustiveDependencies: Another theme or other sizes draw other tiles.
  useLayoutEffect(() => {
    if (!shown.current) return;
    const tiles = [...shown.current.querySelectorAll<HTMLElement>('.widget-preview-tile > *')];
    const measure = () =>
      setTall(
        tiles
          .flatMap(({ offsetHeight, offsetWidth, dataset: { size } }) =>
            offsetHeight > (size === 'medium' ? offsetWidth / 2 : offsetWidth) + 4 ? [size] : [],
          )
          .join(' '),
      );
    const watch = new ResizeObserver(measure);
    for (const tile of tiles) watch.observe(tile);
    return () => watch.disconnect();
  }, [content, theme, drawn]);
  return (
    <div className="widget-preview" ref={shown}>
      {sizes.map((size) => (
        <figure key={size} data-size={size}>
          <figcaption>
            {sizeNames[size]}
            {tall.split(' ').includes(size) ? <strong>, too tall for its place</strong> : null}
          </figcaption>
          <ErrorBoundary resetKeys={[content]} fallback={<p className="widget-message">This size cannot be drawn.</p>}>
            <div className={size === 'bar' ? 'widget-preview-bar' : 'widget-preview-tile'} inert>
              <WidgetView content={content} size={size} scope={sampleScope(content.manifest, size, now, theme)} assets={assets} draft />
            </div>
          </ErrorBoundary>
        </figure>
      ))}
    </div>
  );
}

/** As wide as Home on a phone. In less room a tile would be drawn as no Home ever shows it. */
const phone = 360;
/** Gives its children at least this width, and makes them smaller as a whole where there is less room. */
export function Fitted({ children, least = phone }: { children: ReactNode; least?: number }) {
  const outside = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const element = outside.current;
    if (!element) return;
    const measure = () => setRoom(element.clientWidth);
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    measure();
    return () => watch.disconnect();
  }, []);
  const small = room > 0 && room < least;
  return (
    <div ref={outside} className="widget-fitted">
      <div style={small ? { zoom: room / least, inlineSize: least } : undefined}>{children}</div>
    </div>
  );
}

/** The widget in the theme on the screen, and smaller in every other one that is installed. */
export function WidgetInThemes(drawable: Drawable) {
  const themes = useInstalledThemes();
  const active = useShownTheme()?.id ?? null;
  const others = [
    ...(active === null ? [] : [{ id: 'orbis', name: 'Orbis', look: null }]),
    ...(themes.data?.themes ?? []).filter((theme) => usable(theme) && theme.id !== active),
  ];
  return (
    <>
      <Fitted>
        <WidgetPreview {...drawable} />
      </Fitted>
      {others.length ? (
        <div className="widget-themes">
          {others.map(({ id, name, look }) => (
            <figure key={id}>
              <figcaption>{name}</figcaption>
              <ThemeFrame name={name} look={look}>
                <Fitted least={478}>
                  <WidgetPreview {...drawable} />
                </Fitted>
              </ThemeFrame>
            </figure>
          ))}
        </div>
      ) : null}
      <p className="widget-message">The values are examples.</p>
      {themes.isError ? <p className="widget-message">{`The other themes could not be read. ${themes.error.message}`}</p> : null}
    </>
  );
}

export function WidgetMessages({ messages }: { messages: Message[] }) {
  if (!messages.length) return null;
  return (
    <ul className="widget-problems" aria-label="What to correct">
      {messages.slice(0, 50).map(({ file, line, column, message, fix, level }) => (
        <li key={`${file}:${line}:${column}:${message}`} data-level={level}>
          <strong>{`${file}, line ${line}`}</strong>
          <span>{`${message} ${fix}`}</span>
        </li>
      ))}
    </ul>
  );
}
