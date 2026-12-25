import type { Message } from '@runtipi/common/schemas/theme/messages';
import { sampleScope } from '@runtipi/common/schemas/widget-preview';
import type { WidgetContent } from '@runtipi/common/schemas/widgets';
import { useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useThemeName } from './widget-data';
import { WidgetView } from './widget-view';

export const sizeNames = { bar: 'Bar', small: 'Small', medium: 'Medium', large: 'Large' } as const;

/** A widget in every size it has, with made-up values. Nothing is asked for it. */
export function WidgetPreview({ content, assets }: { content: WidgetContent; assets: (path: string) => string | undefined }) {
  const [now] = useState(() => Date.now());
  const theme = useThemeName();
  return (
    <div className="widget-preview">
      {content.manifest.sizes.map((size) => (
        <figure key={size} data-size={size}>
          <figcaption>{sizeNames[size]}</figcaption>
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
