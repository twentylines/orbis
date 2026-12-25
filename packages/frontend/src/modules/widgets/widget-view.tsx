import { createFormat, resolveTemplate, type TemplateScope } from '@runtipi/common/schemas/template-view';
import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import type { WidgetContent } from '@runtipi/common/schemas/widgets';
import { useMemo } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTemplateActions } from './template-actions';
import { TemplateView } from './template-view';
import { useWidgetContent, useWidgetPlace, useWidgetScope, type WidgetState } from './widget-data';
import './widget-view.css';

/** Files of a widget by their path. The server and the editor keep them in different places. */
type Assets = (path: string) => string | undefined;
type ViewProps = { content: WidgetContent; size: WidgetSize; scope: TemplateScope; assets: Assets; draft?: boolean };

/** The checker writes these two exactly so. A draft gets a name of its own and leaves the active widget beside it alone. */
export function widgetStyle({ css, manifest: { id } }: Pick<WidgetContent, 'css' | 'manifest'>, name: string, assets: Assets) {
  return css
    .replaceAll(`[data-widget="${id}"]`, `[data-widget="${name}"]`)
    .replace(/orbis-asset:(assets\/[A-Za-z0-9._/-]+)/g, (_whole, path: string) => assets(path) ?? '');
}

/** One widget with the values it is given. Nothing it draws reaches over the edge of its box. */
export function WidgetView({ content, size, scope, assets, draft = false }: ViewProps) {
  const { appearance } = useDesktopPreferences().preferences;
  const format = useMemo(() => createFormat({ hour12: appearance.timeFormat === '12h' }), [appearance.timeFormat]);
  const nodes = useMemo(() => resolveTemplate(content.nodes, scope, format), [content.nodes, format, scope]);
  const { press, question } = useTemplateActions();
  const name = draft ? `${content.manifest.id}:draft` : content.manifest.id;
  const style = useMemo(() => widgetStyle(content, name, assets), [assets, content, name]);
  return (
    <div className="widget-view" data-widget={name} data-size={size}>
      {style ? <style>{style}</style> : null}
      <TemplateView nodes={nodes} host={{ asset: assets, press }} />
      {question}
    </div>
  );
}

const when = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The same few words for every widget that has nothing current to show. */
export function WidgetMessage({ name, size, state, reason, at }: WidgetState & { name: string; size: WidgetSize }) {
  if (state === 'ready') return null;
  if (size === 'bar')
    return state === 'stale' ? null : <span>{state === 'loading' ? name : `${name}: ${state === 'failed' ? 'no answer' : 'not available'}`}</span>;
  if (state === 'stale')
    return (
      <p className="widget-note">
        {at ? `From ${when(at)}. ` : ''}
        {reason}
      </p>
    );
  return (
    <div className="widget-message">
      <h2>{name}</h2>
      {state === 'loading' ? <LoadingRows label={`Loading ${name}`} rows={2} /> : <p>{reason ?? 'This widget cannot be shown.'}</p>}
    </div>
  );
}

function LiveWidget({ content, size, assets }: Pick<ViewProps, 'content' | 'size' | 'assets'>) {
  const { scope, ...state } = useWidgetScope(content, size);
  const { name } = content.manifest;
  return (
    <>
      {state.state === 'ready' || state.state === 'stale' ? <WidgetView content={content} size={size} scope={scope} assets={assets} /> : null}
      <WidgetMessage name={name} size={size} {...state} />
    </>
  );
}

/** A widget by its name, with its own reading, its own failures and nothing else on the page depending on it. */
export function Widget({ id, size }: { id: string; size: WidgetSize }) {
  const content = useWidgetContent(id);
  const assets = useMemo(() => (path: string) => `/api/widgets/own/${encodeURIComponent(id)}/${path}`, [id]);
  const { data } = content;
  if (!data)
    return (
      <WidgetMessage name={id} size={size} state={content.isError ? 'failed' : 'loading'} {...(content.error && { reason: content.error.message })} />
    );
  const { name, sizes } = data.manifest;
  if (!sizes.includes(size))
    return <WidgetMessage name={name} size={size} state="failed" reason="This widget no longer has this size. Remove it and add it again." />;
  return (
    <ErrorBoundary
      resetKeys={[data.digest, size]}
      fallback={<WidgetMessage name={name} size={size} state="failed" reason="This widget could not be drawn." />}
    >
      <LiveWidget content={data} size={size} assets={assets} />
    </ErrorBoundary>
  );
}

/** Every widget this account has put into the bar, as one line. It is empty until there is one, so a bar can always place it. */
export function BarWidgets({ className }: { className?: string }) {
  const { content } = useWidgetPlace('bar');
  if (!content.widgets.length) return null;
  return (
    <div className={['widget-bar', className].filter(Boolean).join(' ')}>
      {content.widgets.map(({ key, widget }) => (
        <Widget key={key} id={widget} size="bar" />
      ))}
    </div>
  );
}
