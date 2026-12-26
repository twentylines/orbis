import { appTools } from './assistant-apps';
import type { AssistantRequest, AssistantSteps } from '@runtipi/common/schemas/assistant';
import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { checkInput, objectSchema, ToolError, type ToolInput } from '../agent-access/agent-input';

const label = { type: 'string', pattern: '\\S', maxLength: 240 } as const;
const name = { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_-]{0,47}$' } as const;
const app = { type: 'string', pattern: '^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$' } as const;
const flag = { type: 'boolean' } as const;
export type InsideTool = { description: string; input: ToolInput; required: string[] };
export const dialogs: Record<string, InsideTool> = {
  ...appTools,
  show_steps: {
    description: 'Show or replace the short plan for this answer. Send all steps each time.',
    input: {
      steps: {
        type: 'array',
        maxItems: 24,
        items: {
          type: 'object',
          properties: { text: label, state: { type: 'string', enum: ['open', 'doing', 'done', 'failed'] } },
          required: ['text', 'state'],
        },
      },
    },
    required: ['steps'],
  },
  ask_person: {
    description:
      'Wait for one answer. Offer options or fields or both. Set isSecret for private values and app for their intended destination. Use the returned secret references.',
    input: {
      title: label,
      reason: label,
      app,
      isMultiple: flag,
      fields: {
        type: 'array',
        maxItems: 10,
        items: {
          type: 'object',
          properties: { name, label, isSecret: flag, isOptional: flag, placeholder: label },
          required: ['name', 'label', 'isSecret'],
        },
      },
      options: {
        type: 'array',
        maxItems: 16,
        items: { type: 'object', properties: { id: name, label, description: label }, required: ['id', 'label'] },
      },
    },
    required: ['title'],
  },
  generate_secret: {
    description: 'Make a strong password for this app. Returns its reference. The person may reveal it once.',
    input: { app, name },
    required: ['app', 'name'],
  },
};
export const describeInside = ([name, { description, input, required }]: [string, InsideTool]) => ({
  name,
  description,
  inputSchema: objectSchema(input, required),
});
export function dialog(name: string, args: unknown) {
  const tool = dialogs[name];
  if (!tool) throw new ToolError('Unknown tool.');
  return checkInput(args, tool.input, tool.required);
}
export function requestPart(input: Record<string, unknown>): AssistantRequest {
  const { app, ...form } = input;
  const part: AssistantRequest = {
    ...(form as Pick<AssistantRequest, 'title' | 'fields' | 'options'>),
    type: 'request',
    id: randomUUID(),
    at: Date.now(),
    state: 'waiting',
  };
  const keys = [...(part.fields ?? []).map((f) => f.name), ...(part.options ?? []).map((o) => o.id)];
  if (!keys.length || new Set(keys).size !== keys.length) throw new ToolError('Give options or fields with distinct names.');
  if (typeof app === 'string') part.subject = { app, name: app.split(':')[0] ?? app };
  return part;
}
export type PersonAnswer = { values?: Record<string, string>; options?: string[]; decline?: boolean };
export function answerRequest(
  part: AssistantRequest,
  { values = {}, options = [], decline }: PersonAnswer,
  secret: (name: string, value: string) => string,
) {
  if (decline) return 'Declined';
  const fields = part.fields ?? [];
  if (
    !Array.isArray(options) ||
    new Set(options).size !== options.length ||
    (part.options && !options.length) ||
    (!part.isMultiple && options.length > 1) ||
    options.some((id) => !part.options?.some((o) => o.id === id)) ||
    !values ||
    Object.keys(values).some((key) => !fields.some((f) => f.name === key))
  )
    throw new BadRequestException('Choose from the question shown.');
  const entries = fields.map((f) => {
    const value = Object.hasOwn(values, f.name) ? values[f.name] : '';
    if (typeof value !== 'string' || (!value && !f.isOptional) || value.length > 8192) throw new BadRequestException('Fill in the required fields.');
    return { f, value };
  });
  return [
    ...options.map((id) => part.options?.find((o) => o.id === id)?.label),
    ...entries.filter((e) => e.value).map(({ f, value }) => `${f.label}: ${f.isSecret ? secret(f.name, value) : value}`),
  ].join('\n');
}
export const stepsPart = (input: Record<string, unknown>): AssistantSteps => ({ type: 'steps', steps: input.steps as AssistantSteps['steps'] });
