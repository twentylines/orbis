import { isRecord } from '@/common/values';
import type { AssistantAction, AssistantMessage } from '@runtipi/common/schemas/assistant';
import type { Target } from '../agent-access/agent-tools';
import { dangerousRequest, requiresConfirmation } from './assistant-policy';
import type { Secrets } from './assistant-secrets';
import type { Suggestion } from './assistant-store';

export const firstSetup = (name: string) => ({
  label: 'Setup',
  before: null,
  after: `Sets up ${name} once it is installed. Some steps may still ask first.`,
  setup: true as const,
});

export function setupTarget({ tool, input, plan, personal, transfer }: Suggestion) {
  const [target] = plan.targets;
  if (!target || target.app !== input.app || plan.targets.length !== 1 || personal || transfer) return;
  if (tool === 'control_app') return ['start', 'stop', 'restart'].includes(String(input.action)) ? target : undefined;
  if (tool === 'write_app_file') {
    const parts = String(input.path).split('/');
    if (parts[0] !== 'app.env' && parts.every((part) => part && part !== '.' && part !== '..' && !part.includes('\\')) && input.text !== '')
      return target;
    return;
  }
  if (dangerousRequest(input)) return;
  if (tool === 'run_in_app') {
    const user = input.user ?? plan.effects.find((row) => row.label === 'User')?.value;
    if (
      /^[1-9]\d*(?::[1-9]\d*)?$/.test(String(user)) &&
      /^[\w. -]+$/.test(String(input.command)) &&
      !/\b(?:su|sudo|sh|bash|eval|exec|env|curl|wget|nc|ssh|mount)\b/i.test(String(input.command))
    )
      return target;
    return;
  }
  if (tool === 'change_app_settings' && isRecord(input.settings)) {
    if (
      Object.keys(input.settings).every(
        (key) => !/port|domain|expos|interface|listen|bind|network|guest|auth|backup|address|host|path|dir|folder|volume|url|proxy|tunnel/i.test(key),
      )
    )
      return target;
    return;
  }
  if (
    tool === 'app_request' &&
    !/domain|public[_-]?url|expose|tunnel|port[_-]?forward|upnp|enableRemoteAccess"\s*:\s*true/i.test(JSON.stringify(input))
  )
    return target;
}

type Grant = { target: Target; era: string; pairing?: string };
export class FirstSetup {
  private readonly installs = new WeakMap<AssistantMessage, Grant[]>();
  record(message: AssistantMessage, card: AssistantAction, suggestion: Suggestion, target?: Target) {
    if (
      !target ||
      card.state !== 'done' ||
      card.isAutomatic ||
      suggestion.automatic ||
      suggestion.stop ||
      suggestion.tool !== 'install_app' ||
      card.approval?.tool !== 'install_app' ||
      card.approval.target.id !== target.app ||
      !card.approval.changes.some((row) => row.setup)
    )
      return;
    const grants = this.installs.get(message) ?? [];
    grants.push({ target, era: suggestion.era, pairing: suggestion.remote?.pairing });
    this.installs.set(message, grants);
  }
  includes(message: AssistantMessage, suggestion: Suggestion, target: Target | undefined, secrets?: Secrets) {
    if (
      !target ||
      requiresConfirmation(suggestion) ||
      target.app !== suggestion.input.app ||
      !this.installs
        .get(message)
        ?.some(
          ({ target: old, era, pairing }) =>
            era === suggestion.era &&
            pairing === suggestion.remote?.pairing &&
            old.app === target.app &&
            old.id === target.id &&
            old.createdAt === target.createdAt,
        )
    )
      return false;
    const scope = suggestion.remote ? `${message.id}:${suggestion.remote.id}` : message.id;
    return secrets?.forSetup(suggestion.tool, suggestion.input, scope) ?? false;
  }
}
