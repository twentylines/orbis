import { randomUUID } from 'node:crypto';
import type { AssistantMessage, AssistantView } from '@runtipi/common/schemas/assistant';
import type { AnswerKind } from '@runtipi/common/schemas/theme/answer-kinds';
import { readAnswerView, type AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { createFormat, resolveTemplate, viewText } from '@runtipi/common/schemas/template-view';
import { isRecord } from '@/common/values';
import { ToolError } from '../agent-access/agent-input';
import { privateName, type Secrets } from './assistant-secrets';
import { storageView } from './assistant-storage';
import { writtenView } from './assistant-view-sources';

const privateWords =
  /passwor|kennwort|contraseñ|mot de passe|\bsenha|wachtwoord|hasło|пароль|密码|パスワード|\bkeys?$|schlüssel|one[- ]time|einmal.?code|\b(?:otp|2fa|totp)\b|(?:recovery|verification|security|backup) code/i;
function refusePrivate(title: string, inputs: unknown) {
  for (const [name, input] of Object.entries(isRecord(inputs) ? inputs : {})) {
    if (!isRecord(input) || (input.kind !== 'text' && input.kind !== 'number')) continue;
    const words = [name, input.label, input.placeholder, ...(input.kind === 'text' ? [title] : [])].map(String);
    if (words.some((one) => privateName(one) || privateWords.test(one)))
      throw new ToolError(`"${name}" asks for something private, and what is typed into a view is sent to you. Use ask_person with a private field.`);
  }
}

/** A disk without folders, categories or reasons still has a view, so its empty lists say what they would hold. */
function measuredDisk(measured: unknown, mount: string): AnswerViewSource {
  const { types, ...source } = storageView(measured, mount);
  const texts = { 'rows.title': 'text', 'rows.inside': 'text', 'kinds.title': 'text', 'reasons.text': 'text' };
  return { ...source, kind: 'storage', types: { ...texts, ...types } };
}

/** Takes the room of a view at once, while Orbis reads its numbers. */
export function pendingView(message: AssistantMessage, { title, kind }: { title: string; kind: AnswerKind }) {
  if (message.parts.filter((part) => part.type === 'view').length >= 8) return undefined;
  const view = { kind, nodes: [], data: [], types: { values: {}, lists: {} }, values: {}, lists: {} };
  const part: AssistantView = { type: 'view', id: randomUUID(), title, at: Date.now(), isPending: true, view };
  message.parts.push(part);
  return part;
}

export function showView(message: AssistantMessage, input: Record<string, unknown>, secrets: Secrets, measured?: unknown, filled?: AnswerViewSource) {
  const views = message.parts.filter((p) => p.type === 'view');
  const previous = views.find((p) => p.id === input.id);
  if (input.id !== undefined && !previous) throw new ToolError('Use the id of a view in this answer.');
  if (!previous && views.length >= 8) throw new ToolError('Eight views are already shown. Replace one by id.');
  refusePrivate(String(input.title), input.inputs);
  const title = secrets.capture(String(input.title));
  const hide = (text: string) => secrets.mask(text, true).replace(/\{\{secret:[\w-]+\}\}/g, '[hidden]');
  const safe = (value: unknown) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(secrets.clean(value)).replace(/\{\{secret:[\w-]+\}\}/g, '[hidden]'));
  const known =
    filled ??
    (input.storage !== undefined
      ? measuredDisk(measured, String(input.storage))
      : input.kind === undefined
        ? undefined
        : writtenView(input.kind, input.rows, input.unit));
  if (!known && input.template === undefined)
    throw new ToolError('Name a source or a measured disk as storage, send a kind with rows, or write a template.');
  const own: Record<string, unknown> = known ?? input;
  const source: AnswerViewSource = {
    ...(known?.kind && { kind: known.kind }),
    template: hide(secrets.capture(String(own.template))),
    icon: (input.icon ?? own.icon) as string | undefined,
    types: own.types as Record<string, string> | undefined,
    data: safe(own.data),
    inputs: safe(own.inputs),
    computed: safe(own.computed),
  };
  const { view, messages } = readAnswerView(source);
  if (!view) throw new ToolError(hide(JSON.stringify({ messages: messages.map(({ line, message, fix }) => ({ line, message, fix })) })));
  const part: AssistantView = { type: 'view', id: previous?.id ?? randomUUID(), title: hide(title), at: Date.now(), view };
  const serialized = JSON.stringify(part);
  if (hide(serialized) !== serialized) throw new ToolError('Remove private values from this view.');
  if (Buffer.byteLength(JSON.stringify([...views.filter((v) => v !== previous), part])) > 256 * 1024)
    throw new ToolError('Keep the views in one answer under 256 KiB. Send fewer rows or replace a view.');
  if (previous) message.parts[message.parts.indexOf(previous)] = part;
  else message.parts.push(part);
  const note = 'The person sees this view. Never repeat its figures or rows in text or a table, add only what it does not say.';
  if (!known) return JSON.stringify({ id: part.id, note });
  const shown = viewText(resolveTemplate(view.nodes, view, createFormat({ hour12: false, locale: 'en' })));
  return JSON.stringify({ id: part.id, shown, note: `${note} A figure you need in a sentence is written exactly as shown.` });
}
