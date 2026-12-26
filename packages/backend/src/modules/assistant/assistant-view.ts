import { randomUUID } from 'node:crypto';
import type { AssistantMessage, AssistantView } from '@runtipi/common/schemas/assistant';
import { readAnswerView, type AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { ToolError } from '../agent-access/agent-input';
import type { Secrets } from './assistant-secrets';

export function showView(message: AssistantMessage, input: Record<string, unknown>, secrets: Secrets) {
  const views = message.parts.filter((p) => p.type === 'view');
  const previous = views.find((p) => p.id === input.id);
  if (input.id !== undefined && !previous) throw new ToolError('Use the id of a view in this answer.');
  if (!previous && views.length >= 8) throw new ToolError('Eight views are already shown. Replace one by id.');
  const data = secrets.clean(input.data);
  const title = secrets.capture(String(input.title));
  const template = secrets.capture(String(input.template));
  const hide = (text: string) => secrets.mask(text, true).replace(/\{\{secret:[\w-]+\}\}/g, '[hidden]');
  const source: AnswerViewSource = {
    template: hide(template),
    icon: input.icon as string | undefined,
    types: input.types as Record<string, string> | undefined,
    data: data === undefined ? undefined : JSON.parse(JSON.stringify(data).replace(/\{\{secret:[\w-]+\}\}/g, '[hidden]')),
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
  return JSON.stringify({ id: part.id });
}
