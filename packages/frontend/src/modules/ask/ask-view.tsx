import { resolveTemplate, type ViewAction } from '@runtipi/common/schemas/template-view';
import { followInputs, givenText, readGiven, type ViewInput } from '@runtipi/common/schemas/theme/view-inputs';
import type { AssistantView } from '@runtipi/common/schemas/assistant';
import type { ApprovedWidget } from '@runtipi/common/schemas/widgets';
import { type ComponentProps, type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Grow } from '@/components/ui/Grow/Grow';
import { useOwnTheme } from '@/modules/themes/active-look';
import { useWidgetFormat, useWidgetScope } from '@/modules/widgets/widget-data';
import { WidgetMessage, WidgetView } from '@/modules/widgets/widget-view';

import { AnswerCard, isKnown } from './views/answer-card';
import { AskInput, askedIn, SendButton, useGiven } from './ask-inputs';

const noAssets = () => undefined;
const noInputs: Record<string, ViewInput> = {};

/** What the assistant drew for this answer: its own numbers beside the live ones of the server, painted by the theme. */
export function AskView({ view, onReply }: { view: AssistantView; onReply: (text: string) => Promise<boolean> }) {
  const isThemed = Boolean(useOwnTheme());
  return (
    <ErrorBoundary
      resetKeys={[view.at, isThemed]}
      fallback={
        <p part="chat.note" className="ask-note">
          This view could not be drawn.
        </p>
      }
    >
      {!isThemed && isKnown(view.view) ? (
        <AnswerCard part={view} onReply={onReply} />
      ) : view.isPending ? (
        <div className="ask-view">
          <WidgetMessage id={view.id} name={view.title} size="large" state="loading" />
        </div>
      ) : (
        <Drawn view={view} onReply={onReply} />
      )}
    </ErrorBoundary>
  );
}

function Drawn({ view: { id, title, view, at }, onReply }: { view: AssistantView; onReply: (text: string) => Promise<boolean> }) {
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
  const { inputs = noInputs } = view;
  const format = useWidgetFormat();
  const { now, isSent, change, setSent } = useGiven(id, at, inputs);
  const { values, lists } = followInputs(view, now, { ...scope.values, ...view.values });
  const whole = { ...scope, values, lists: { ...scope.lists, ...lists } };
  const answer = ({ action, target }: ViewAction) => (action === 'reply' && target ? () => void onReply(target) : undefined);

  const [tries, setTries] = useState(0);
  const box = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (tries) box.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [tries]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { names, button } = askedIn(resolveTemplate(view.nodes, whole, format));
    const shown = names.flatMap((name) => (inputs[name] ? [{ input: inputs[name], given: now[name] }] : []));
    if (!button || isSent) return;
    if (shown.some(({ input, given }) => readGiven(input, given).problem)) return setTries(tries + 1);
    const lines = shown.map(({ input, given }) => [input.label, givenText(input, given, format)]).filter(([, words]) => words);
    setSent(true);
    if (!(await onReply([button, ...lines.map((line) => line.join(': '))].join('\n')))) setSent(false);
  };
  const controls: ComponentProps<typeof WidgetView>['controls'] = {
    part: (node, children) => (node.press?.action === 'send' ? <SendButton isSent={isSent}>{children}</SendButton> : undefined),
    input: ({ name }) =>
      inputs[name] ? (
        <AskInput
          input={inputs[name]}
          given={now[name] ?? ''}
          format={format}
          isSent={isSent}
          isTried={tries > 0}
          onChange={(value) => change(name, value)}
        />
      ) : null,
  };
  const drawn = (
    <>
      <WidgetView content={content} size="large" scope={whole} assets={noAssets} answer={answer} controls={controls} />
      {reason ? (
        <p part="chat.note" className="ask-note">
          {reason}
        </p>
      ) : null}
    </>
  );
  if (!view.inputs) return <div className="ask-view">{drawn}</div>;
  return (
    <Grow step="">
      <form ref={box} className="ask-view" noValidate autoComplete="off" onSubmit={submit}>
        {drawn}
      </form>
    </Grow>
  );
}
