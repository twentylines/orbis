import { PastTime } from '@/desktop/past-time';
import { resolveTemplate, type TemplateScope, type ViewNode } from '@runtipi/common/schemas/template-view';
import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import type { ApprovedWidget, WidgetContent } from '@runtipi/common/schemas/widgets';
import { IconAlertTriangle } from '@tabler/icons-react';
import { createContext, memo, type ReactNode, useContext, useMemo, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useFileAddresses } from '@/lib/private-files';
import { useTemplateActions } from './template-actions';
import { layoutMarks, type TemplateHost, TemplateView } from './template-view';
import { useWidgetContent, useWidgetFormat, useWidgetScope, type WidgetState } from './widget-data';
import { iconSource, WidgetPicture } from './widget-icons';

/** Files of a widget by their path. The server and the editor keep them in different places. */
type Assets = (path: string) => string | undefined;
type ViewProps = {
  content: WidgetContent;
  size: WidgetSize;
  scope: TemplateScope;
  assets: Assets;
  draft?: boolean;
  stale?: Stale | undefined;
  /** What only the conversation around it can do. */
  answer?: TemplateHost['press'];
  controls?: Pick<TemplateHost, 'input' | 'part'>;
};

/** The checker writes these two exactly so. A draft gets a name of its own and leaves the active widget beside it alone. */
export function widgetStyle({ css, manifest: { id } }: Pick<WidgetContent, 'css' | 'manifest'>, name: string, assets: Assets) {
  return css
    .replaceAll(`[data-widget="${id}"]`, `[data-widget="${name}"]`)
    .replace(/orbis-asset:(assets\/[A-Za-z0-9._/-]+)/g, (_whole, path: string) => assets(path) ?? '');
}

const when = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

const foldedKey = 'orbis-widgets-folded';
const foldedWidgets = (): string[] => {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(foldedKey) ?? '[]');
    return Array.isArray(stored) ? stored.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
};
/** Sets apart the places where the same widget can be folded. Home has none. */
export const FoldContext = createContext('');
/** Only a theme with a button for it folds widgets, so this stays with the browser like the theme itself. */
function useFold(key: string) {
  const [folded, setFolded] = useState(() => foldedWidgets().includes(key));
  const fold = () => {
    setFolded(!folded);
    const others = foldedWidgets().filter((entry) => entry !== key);
    try {
      localStorage.setItem(foldedKey, JSON.stringify(folded ? others : [...others, key].slice(-100)));
    } catch {
      // Without storage it is unfolded again after the next load.
    }
  };
  return { folded, fold };
}

type Header = { icon?: string | undefined; title: ReactNode; detail?: string | undefined; tint?: string | undefined; caption?: boolean };
type Stale = { at?: number | undefined; reason?: string | undefined };
type TileProps = { id: string; name: string; size: WidgetSize; header: Header; stale?: Stale | undefined; children: ReactNode };
/** The frame every widget stands in. Nothing reaches over its edge, whatever the styles of the widget say. */
function Tile({ id, name, size, header: { icon, title, detail, tint, caption }, stale, children }: TileProps) {
  const { folded, fold } = useFold(`${useContext(FoldContext)}${id}:${size}`);
  const [open, setOpen] = useState(false);
  const from = stale?.at ? when(stale.at) : 'Old';
  return (
    <section
      part="widget"
      className="widget-card"
      aria-label={name}
      data-size={size}
      data-stale={stale ? true : undefined}
      data-folded={folded || undefined}
      data-tint={tint}
    >
      <header part="widget.header" data-kind={caption ? 'caption' : undefined}>
        {icon ? (
          <span part="widget.icon" {...iconSource(icon)} aria-hidden="true">
            <WidgetPicture name={icon} small />
          </span>
        ) : null}
        <h2 part="widget.title">{title}</h2>
        {detail ? <span part="widget.detail">{detail}</span> : null}
        <button type="button" part="widget.fold" aria-expanded={!folded} aria-label={`Show ${name}`} onClick={fold} />
      </header>
      {children}
      {stale ? (
        <div part="widget.note" data-open={open || undefined}>
          <button type="button" aria-expanded={open} aria-label={`${name}, ${stale.at ? `from ${from}` : 'old'}, why`} onClick={() => setOpen(!open)}>
            <IconAlertTriangle size={14} aria-hidden="true" />
            {from}
          </button>
          <p hidden={!open}>{stale.reason}</p>
        </div>
      ) : null}
    </section>
  );
}

type Head = Extract<ViewNode, { type: 'part' }>;
const isHead = (node: ViewNode): node is Head => node.type === 'part' && node.name === 'widget.header';

/** One widget with the values it is given. */
export function WidgetView({ content, size, scope, assets, draft = false, stale, answer, controls }: ViewProps) {
  const format = useWidgetFormat();
  const nodes = useMemo(() => resolveTemplate(content.nodes, scope, format), [content.nodes, format, scope]);
  const { press, question } = useTemplateActions();
  const { id, name: label, icon, tint } = content.manifest;
  const name = draft ? `${id}:draft` : id;
  const style = useMemo(() => widgetStyle(content, name, assets), [assets, content, name]);
  const host: TemplateHost = { asset: assets, press: (action) => answer?.(action) ?? press(action), ...controls };
  const own = style ? <style>{style}</style> : null;
  if (size === 'bar')
    return (
      <div className="widget-view" data-widget={name} data-size={size}>
        {own}
        <TemplateView nodes={nodes} host={host} />
        {question}
      </div>
    );
  const head = nodes.find(isHead);
  const body = nodes.filter((node) => node !== head);
  return (
    <Tile
      id={name}
      name={label}
      size={size}
      stale={stale}
      header={{
        icon: head?.block?.icon ?? icon,
        title: head?.children.length ? <TemplateView nodes={head.children} host={host} /> : label,
        detail: head?.block?.detail,
        tint: head?.block?.tint ?? tint,
        caption: !head,
      }}
    >
      <div part="widget.body" className="widget-view" data-widget={name} data-size={size} {...layoutMarks(body)}>
        {own}
        <TemplateView nodes={body} host={host} />
        {question}
      </div>
    </Tile>
  );
}

const troubles = { loading: '', ready: '', stale: '', failed: 'No answer', unavailable: 'Not available' };
/** What stands in the place of a widget that has nothing to show. */
export function WidgetMessage({
  id,
  name,
  icon,
  size,
  state,
  reason,
}: Omit<WidgetState, 'state'> & { state: WidgetState['state'] | 'past'; id: string; name: string; icon?: string | undefined; size: WidgetSize }) {
  if (state === 'ready' || state === 'stale') return null;
  // What it showed back then is not kept.
  if (state === 'past')
    return (
      <Tile id={id} name={name} size={size} header={{ title: '', caption: true }}>
        <div part="widget.body" className="widget-view" data-size={size}>
          <div part="widget.foot">
            <span part="icon" aria-hidden="true">
              <WidgetPicture name={icon ?? 'alert'} />
            </span>
            <div part="name">{name}</div>
          </div>
        </div>
      </Tile>
    );
  if (size === 'bar') return <span>{state === 'loading' ? name : `${name}: ${troubles[state].toLowerCase()}`}</span>;
  return (
    <Tile id={id} name={name} size={size} header={{ icon, title: name }}>
      <div part="widget.body" className="widget-view" data-size={size}>
        {state === 'loading' ? (
          <>
            <output className="visually-hidden">{`Loading ${name}`}</output>
            <span className="orbis-skeleton widget-loading-value" />
            <span className="orbis-skeleton widget-loading-line" />
          </>
        ) : (
          <div part="widget.foot">
            <span part="icon" data-level={state === 'failed' ? 'warning' : undefined} aria-hidden="true">
              <WidgetPicture name={state === 'failed' ? 'alert' : (icon ?? 'alert')} />
            </span>
            <div part="name">{troubles[state]}</div>
            <div part="line">{reason ?? 'This widget cannot be shown.'}</div>
          </div>
        )}
      </div>
    </Tile>
  );
}

function LiveWidget({ content, size, only, assets }: Pick<ViewProps, 'size' | 'assets'> & { content: ApprovedWidget; only?: string | undefined }) {
  const { scope, ...state } = useWidgetScope(content, size, only);
  const past = useContext(PastTime) !== null;
  const { id, name, icon } = content.manifest;
  if (state.state === 'ready' || state.state === 'stale')
    return <WidgetView content={content} size={size} scope={scope} assets={assets} stale={state.state === 'stale' ? state : undefined} />;
  return <WidgetMessage id={id} name={name} icon={icon} size={size} {...state} state={past ? 'past' : state.state} />;
}

const noFiles: string[] = [];
/** The pictures and fonts of one exact version of a widget. */
export const useWidgetFiles = (id: string, digest = '', paths = noFiles) =>
  useFileAddresses(`/api/widgets/own/${encodeURIComponent(id)}/files/${digest}/`, digest ? paths : noFiles);

/** A widget by its name, with its own reading, its own failures and nothing else on the page depending on it. `only` is the one entry it shows. */
export const Widget = memo(function Widget({ id, size, only }: { id: string; size: WidgetSize; only?: string | undefined }) {
  const content = useWidgetContent(id);
  const { data } = content;
  const assets = useWidgetFiles(id, data?.digest, data?.assets);
  if (!data)
    return (
      <WidgetMessage
        id={id}
        name={id}
        size={size}
        state={content.error ? 'failed' : 'loading'}
        {...(content.error && { reason: content.error.message })}
      />
    );
  const { name, icon, sizes } = data.manifest;
  if (!sizes.includes(size))
    return (
      <WidgetMessage
        id={id}
        name={name}
        icon={icon}
        size={size}
        state="failed"
        reason="This widget no longer has this size. Remove it and add it again."
      />
    );
  return (
    <ErrorBoundary
      resetKeys={[data.digest, size]}
      fallback={<WidgetMessage id={id} name={name} icon={icon} size={size} state="failed" reason="This widget could not be drawn." />}
    >
      <LiveWidget content={data} size={size} only={only} assets={assets} />
    </ErrorBoundary>
  );
});
