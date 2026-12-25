import type { AssistantAction, AssistantMessage as Message } from '@runtipi/common/schemas/assistant';
import { Link } from 'react-router';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Markdown } from '@/components/markdown/markdown';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AssistantDraft, AppearanceReview } from './assistant-draft';

type Decide = (action: AssistantAction, confirm: boolean) => void;
const outcome: Record<Exclude<AssistantAction['state'], 'waiting' | 'done'>, string> = {
  running: 'Orbis is doing this now.',
  failed: 'This did not work.',
  declined: 'Declined. Nothing was changed.',
  expired: 'Too old to confirm. Ask for it again.',
  unsure: 'Orbis restarted meanwhile and cannot tell how this ended. Check it before you try again.',
};

function Action({ action, pending, onDecide, onLeave }: { action: AssistantAction; pending: boolean; onDecide: Decide; onLeave: () => void }) {
  const { title, subject, details, destructive, state } = action;
  return (
    <section className="assistant-action" aria-label={title}>
      <div className="assistant-action-title">
        {subject?.app ? <AppLogo urn={subject.app} size={32} alt="" /> : null}
        <strong>{title}</strong>
      </div>
      {details.length ? (
        <dl>
          {details.map(({ label, value }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: The rows of a suggestion never change, and two can have the same label.
            <div key={index}>
              <dt>{label}</dt>
              <dd tabIndex={value.length > 400 ? 0 : undefined}>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {action.approval?.effects.warnings.map((warning) => (
        <p key={warning}>{warning}</p>
      ))}
      {action.approval
        ? Object.entries({
            Network: action.approval.access.network,
            Folders: action.approval.access.folders,
            Addresses: action.approval.access.addresses,
          }).map(([label, values]) =>
            values.length ? (
              <p key={label}>
                {label}: {values.join(', ')}
              </p>
            ) : null,
          )
        : null}
      {action.progress ? (
        <p>
          {action.progress.status} · {action.progress.phase ?? action.progress.id}
        </p>
      ) : null}
      {action.reviewing ? (
        <AppearanceReview action={action} pending={pending} onDone={(confirm) => onDecide(action, confirm)} />
      ) : state !== 'waiting' ? (
        <p>
          {state === 'done' ? (
            action.isTask ? (
              <>
                Started. See how it goes in the{' '}
                <Link to="/tasks" className="assistant-tasks" onClick={onLeave}>
                  Task centre
                </Link>
                .
              </>
            ) : (
              'Done.'
            )
          ) : state === 'unsure' && action.result ? (
            ''
          ) : (
            outcome[state]
          )}
          {(state === 'failed' || state === 'unsure') && action.result ? ` ${action.result}` : null}
        </p>
      ) : destructive ? (
        <div className="assistant-choices">
          <Button type="button" disabled={pending} onClick={() => onDecide(action, false)}>
            Cancel
          </Button>
          <Button type="button" intent="danger" loading={pending} onClick={() => onDecide(action, true)}>
            {title}
          </Button>
        </div>
      ) : (
        <ActionConfirmationChoices
          confirmLabel={`Confirm: ${title}`}
          cancelLabel={`Decline: ${title}`}
          pending={pending}
          cancelDisabled={pending}
          onConfirm={() => onDecide(action, true)}
          onCancel={() => onDecide(action, false)}
        />
      )}
    </section>
  );
}

export function AssistantMessage({
  message,
  deciding,
  onDecide,
  onLeave,
}: {
  message: Message;
  deciding: ReadonlySet<string>;
  onDecide: Decide;
  onLeave: () => void;
}) {
  const { role, parts, state, problem } = message;
  if (role === 'person') return <p className="assistant-question">{parts.map((part) => (part.type === 'text' ? part.text : ''))}</p>;
  const looked = parts.flatMap((part) => (part.type === 'tool' ? [part.title] : []));
  return (
    <article className="assistant-answer" aria-label="Answer" aria-busy={state === 'running'}>
      {looked.length ? <p className="assistant-looked">{`Looked at: ${looked.join(', ')}`}</p> : null}
      {parts.map((part, index) =>
        part.type === 'action' ? (
          <Action key={part.id} action={part} pending={deciding.has(part.id)} onDecide={onDecide} onLeave={onLeave} />
        ) : part.type === 'draft' ? (
          <AssistantDraft
            key={`${part.kind}:${part.id}`}
            draft={part}
            hasReview={parts.some((p) => p.type === 'action' && p.approval?.tool === 'approve_widget' && p.appearance?.digest === part.digest)}
          />
        ) : part.type === 'text' && part.text ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Parts are only ever added at the end.
          <Markdown key={index} className="assistant-text" content={part.text} isPassive />
        ) : null,
      )}
      {state === 'running' ? <output className="assistant-looked">{parts.length ? 'Working…' : 'Thinking…'}</output> : null}
      {state === 'stopped' && !problem ? <p className="assistant-looked">Stopped.</p> : null}
      {problem ? <InlineFeedback variant="warning">{problem}</InlineFeedback> : null}
    </article>
  );
}
