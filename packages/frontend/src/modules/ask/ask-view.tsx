import type { ViewAction } from '@runtipi/common/schemas/template-view';
import type { AssistantView } from '@runtipi/common/schemas/assistant';
import type { ApprovedWidget } from '@runtipi/common/schemas/widgets';
import { useMemo } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useWidgetScope } from '@/modules/widgets/widget-data';
import { WidgetView } from '@/modules/widgets/widget-view';

const noAssets = () => undefined;

/** What the assistant drew for this answer: its own numbers beside the live ones of the server, painted by the theme. */
export function AskView({ view, onReply }: { view: AssistantView; onReply: (text: string) => void }) {
  return (
    <ErrorBoundary
      resetKeys={[view.at]}
      fallback={
        <p part="chat.note" className="ask-note">
          This view could not be drawn.
        </p>
      }
    >
      <Drawn view={view} onReply={onReply} />
    </ErrorBoundary>
  );
}

function Drawn({ view: { id, title, view }, onReply }: { view: AssistantView; onReply: (text: string) => void }) {
  const content = useMemo(
    (): ApprovedWidget => ({
      manifest: {
        api: 1,
        engine: '1.0',
        id: `view-${id}`,
        name: title,
        version: '1.0.0',
        sizes: ['large'],
        data: view.data,
        screenshots: [],
        changes: [],
        ...(view.icon && { icon: view.icon }),
      },
      nodes: view.nodes,
      css: '',
      types: view.types,
      assets: [],
      digest: id,
      approval: '',
    }),
    [id, title, view],
  );
  const { scope, reason } = useWidgetScope(content, 'large');
  const whole = useMemo(() => ({ ...scope, values: { ...scope.values, ...view.values }, lists: { ...scope.lists, ...view.lists } }), [scope, view]);
  const answer = ({ action, target }: ViewAction) => (action === 'reply' && target ? () => onReply(target) : undefined);
  return (
    <div className="ask-view">
      <WidgetView content={content} size="large" scope={whole} assets={noAssets} answer={answer} />
      {reason ? (
        <p part="chat.note" className="ask-note">
          {reason}
        </p>
      ) : null}
    </div>
  );
}
