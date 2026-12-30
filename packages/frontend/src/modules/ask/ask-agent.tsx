import { IconCheck, IconCopy, IconEye, IconKey, IconMessageQuestion, IconLock, IconAlertTriangle } from '@tabler/icons-react';
import type { AssistantRequest, AssistantSteps } from '@runtipi/common/schemas/assistant';
import { type CSSProperties, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AppLogo } from '@/components/app-logo/app-logo';
import { PasswordInput } from '@/components/ui/PasswordInput/PasswordInput';
import { copyText } from '@/lib/clipboard';
import { AskSpinner } from './ask-doing';
import { Turning } from './ask-turning';

export type RequestAnswer = { values?: Record<string, string>; options?: string[]; decline?: true };

/** The plan of a longer job. */
export function Plan({ steps, isOver }: AssistantSteps & { isOver: boolean }) {
  const done = steps.filter(({ state }) => state === 'done').length;
  const at = steps.findIndex(({ state }) => state === 'doing');
  return (
    <ol className="ask-plan" aria-label="Steps">
      {steps.map(({ text, state }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: A step is known by its place in the plan.
        <li key={index} data-state={state === 'doing' && isOver ? 'left' : state} style={{ '--at': index } as CSSProperties}>
          <span className="ask-plan-mark" {...(state === 'doing' && isOver ? { role: 'img', 'aria-label': 'Not finished' } : {})}>
            {state === 'done' ? (
              <IconCheck size={14} stroke={3.2} aria-label="Done" />
            ) : state === 'failed' ? (
              <IconAlertTriangle size={18} aria-label="Failed" />
            ) : state === 'doing' && !isOver ? (
              <AskSpinner size={22} />
            ) : null}
          </span>
          <span>{text}</span>
          {index === (at < 0 ? steps.length - 1 : at) ? (
            <small>
              <Turning>{`${done} of ${steps.length}`}</Turning>
            </small>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

const answered = { answered: 'Answered', declined: 'Skipped', expired: 'Too old to answer. Ask for it again.' };

/** What was typed for an open question, wherever that is shown next. Private values are never in here. */
const drafts = new Map<string, Record<string, string>>();

/** Something only the person knows. What is typed into a private box goes to Orbis and never to the AI. */
export function Request({
  request,
  isBare,
  pending,
  onAnswer,
  onLater,
}: {
  request: AssistantRequest;
  isBare?: boolean;
  pending: boolean;
  onAnswer: (request: AssistantRequest, answer: RequestAnswer) => Promise<void>;
  onLater?: () => void;
}) {
  const { title, reason, subject, fields = [], options = [], isMultiple, state, answer } = request;
  const { t } = useTranslation();
  const id = useId();
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [problem, setProblem] = useState('');
  const secret = fields.filter(({ isSecret }) => isSecret);
  const isPrivate = secret.length > 0;
  const isAllPrivate = secret.length === fields.length && !options.length;
  const send = async (given: RequestAnswer, form?: HTMLFormElement) => {
    setProblem('');
    try {
      await onAnswer(request, given);
      drafts.delete(request.id);
      form?.reset();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'This could not be sent. Try again.');
    }
  };
  const direct = options.length > 0 && !isMultiple && !fields.length;
  return (
    <section part={isBare ? undefined : 'chat.permission'} className="ask-asks" data-bare={isBare || undefined} aria-label={title}>
      <div className="ask-asks-top">
        <span className="ask-mark-room">
          {subject?.app ? (
            <AppLogo urn={subject.app} size={24} alt="" />
          ) : isPrivate ? (
            <IconKey size={20} aria-hidden="true" />
          ) : (
            <IconMessageQuestion size={20} aria-hidden="true" />
          )}
        </span>
        <span>
          <b part="chat.permission.title">{title}</b>
          {state === 'waiting' && reason ? <small>{reason}</small> : null}
        </span>
      </div>
      {state === 'waiting' ? (
        <form
          className="ask-request"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const given = new FormData(form);
            void send(
              {
                ...(fields.length
                  ? { values: Object.fromEntries(fields.flatMap(({ name }) => (given.get(name) ? [[name, String(given.get(name))]] : []))) }
                  : {}),
                ...(options.length ? { options: [...picked] } : {}),
              },
              form,
            );
          }}
        >
          {options.length ? (
            <div className="ask-options">
              {options.map(({ id: option, label, description }) => (
                <button
                  key={option}
                  part="button"
                  type="button"
                  disabled={pending}
                  aria-pressed={direct ? undefined : picked.includes(option)}
                  onClick={() => {
                    if (direct) void send({ options: [option] });
                    else setPicked((now) => (now.includes(option) ? now.filter((one) => one !== option) : isMultiple ? [...now, option] : [option]));
                  }}
                >
                  <span className="ask-row-text">
                    <b>{label}</b>
                    {description ? <small>{description}</small> : null}
                  </span>
                  {direct ? null : (
                    <span className="ask-tick-box" data-on={picked.includes(option) || undefined} aria-hidden="true">
                      {picked.includes(option) ? <IconCheck size={14} stroke={3.2} /> : null}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ) : null}
          {fields.map(({ name, label, isSecret, isOptional, placeholder }) => {
            const field = {
              id: `${id}-${name}`,
              name,
              placeholder,
              required: !isOptional,
              disabled: pending,
              maxLength: 4096,
              spellCheck: false,
              autoCapitalize: 'none',
            };
            return (
              <div key={name} className="ask-entry">
                <label htmlFor={field.id}>{isOptional ? `${label} (optional)` : label}</label>
                {isSecret ? (
                  <PasswordInput {...field} autoComplete="new-password" />
                ) : (
                  <input
                    {...field}
                    part="field"
                    className="form-control"
                    type="text"
                    autoComplete="off"
                    defaultValue={drafts.get(request.id)?.[name]}
                    onChange={({ target }) => drafts.set(request.id, { ...drafts.get(request.id), [name]: target.value })}
                  />
                )}
              </div>
            );
          })}
          {isPrivate ? (
            <p className="ask-private">
              <IconLock size={16} aria-hidden="true" />
              {isAllPrivate
                ? 'Only Orbis gets this. The AI cannot see it.'
                : `The AI cannot see: ${secret.map(({ label }) => label).join(', ')}. It can see the rest.`}
            </p>
          ) : null}
          {problem ? (
            <p className="ask-note" role="alert">
              <IconAlertTriangle size={18} aria-hidden="true" />
              {problem}
            </p>
          ) : null}
          <div part="chat.permission.actions" className="ask-answers">
            {direct ? null : (
              <button part="button" type="submit" data-yes="" disabled={pending || (options.length > 0 && !fields.length && !picked.length)}>
                Continue
              </button>
            )}
            <button part="button" type="button" disabled={pending} onClick={() => void send({ decline: true })}>
              Skip
            </button>
            {onLater && fields.length ? (
              <button part="button" type="button" className="ask-later" onClick={onLater}>
                {t('ASK_CALL_LATER')}
              </button>
            ) : null}
          </div>
        </form>
      ) : (
        <output className="ask-said" data-state={state}>
          {(state === 'answered' && answer) || answered[state]}
        </output>
      )}
    </section>
  );
}

const token = /\{\{secret:([\w.-]{1,80})\}\}/g;
export const secretsIn = (text: string) => [...new Set([...text.matchAll(token)].map(([, name = '']) => name))];
const plainName = (name: string) => {
  const words = name.replace(/[-_.]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
export const withoutSecrets = (text: string) => text.replace(token, (_match, name: string) => `**${plainName(name)}**`);

/** A password that Orbis keeps. The AI knows only its name, and the person can look at it here. */
export function Secret({ name, reveal }: { name: string; reveal: (name: string) => Promise<string> }) {
  const [value, setValue] = useState<string>();
  const [said, setSaid] = useState('');
  const label = plainName(name);
  return (
    <div className="ask-secret">
      <IconKey size={18} aria-hidden="true" />
      <span>{label}</span>
      <output>{said || (value ?? '••••••••••')}</output>
      <button
        part="button"
        type="button"
        data-wordless=""
        aria-label={value === undefined ? `Show ${label}` : `Copy ${label}`}
        onClick={() => {
          if (value === undefined)
            void reveal(name)
              .then(setValue)
              .catch((error) => setSaid(error instanceof Error ? error.message : 'Not available any more'));
          else
            void copyText(value).then((copied) => {
              setSaid(copied ? 'Copied' : 'It could not be copied here');
              window.setTimeout(() => setSaid(''), 1500);
            });
        }}
      >
        {value === undefined ? <IconEye size={18} aria-hidden="true" /> : <IconCopy size={18} aria-hidden="true" />}
      </button>
    </div>
  );
}
