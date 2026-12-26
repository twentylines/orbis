import { type } from 'arktype';
import { isRecord } from '@/common/values';
import type { AssistantAction, AssistantMessage } from '@runtipi/common/schemas/assistant';
import type { Target } from '../agent-access/agent-tools';
import { requiresConfirmation } from './assistant-policy';
import { jellyfinClient, type Secrets } from './assistant-secrets';
import type { Suggestion } from './assistant-store';

export const firstSetup = (name: string) => ({
  label: 'Setup',
  before: null,
  after: `Sets up ${name} once it is installed. Some steps may still ask first.`,
  setup: true as const,
});

const password = /^\{\{secret:[\w-]+\}\}$/;
const account = { username: 'string > 0', password } as const;
const jellyfin = type({
  '+': 'reject',
  UICulture: 'string',
  MetadataCountryCode: 'string',
  PreferredMetadataLanguage: 'string',
});
const adguard = type({
  web: { ip: "'0.0.0.0'", port: '3000' },
  dns: { ip: "'0.0.0.0'", port: '53' },
  ...account,
}).onDeepUndeclaredKey('reject');
const setupRequests = {
  'adguard/control/install/configure': adguard,
  'adguard/control/login': type({ '+': 'reject', name: 'string > 0', password }),
  'pihole/api/auth': type({ '+': 'reject', password }),
  'jellyfin/Startup/Configuration': jellyfin,
  'jellyfin/Startup/User': type({ '+': 'reject', Name: 'string > 0', Password: password }),
  'jellyfin/Startup/RemoteAccess': type({ '+': 'reject', EnableRemoteAccess: 'false', EnableAutomaticPortMapping: 'false' }),
  'jellyfin/Startup/Complete': type({ '+': 'reject' }),
  'immich/api/auth/admin-sign-up': type({ '+': 'reject', email: 'string', name: 'string', password }),
  'homeassistant/api/onboarding/users': type({ '+': 'reject', client_id: 'string', name: 'string', language: 'string', ...account }),
};
const login = type({ '+': 'reject', ...account });
const preferences = type({ '+': 'reject', json: /^\s*\{\s*"web_ui_password"\s*:\s*"\{\{secret:[\w-]+\}\}"\s*\}\s*$/ });

function setupRequest(input: Suggestion['input']) {
  if (input.method !== 'POST' || input.body !== undefined) return false;
  const name = String(input.app).split(':')[0]?.replaceAll('-', '');
  const app = name === 'adguardhome' ? 'adguard' : name === 'homeassistant1' ? 'homeassistant' : name;
  if (!isRecord(input.headers ?? {})) return false;
  for (const [key, value] of Object.entries(input.headers ?? {}))
    if (app !== 'jellyfin' || key.toLowerCase() !== 'authorization' || value !== jellyfinClient) return false;
  if (app === 'qbittorrent' && input.json === undefined) {
    if (input.path === '/api/v2/auth/login') return login.allows(input.form);
    if (input.path === '/api/v2/app/setPreferences') return preferences.allows(input.form);
  }
  const key = `${app}${input.path}`;
  return input.form === undefined && Object.hasOwn(setupRequests, key) && setupRequests[key as keyof typeof setupRequests].allows(input.json);
}

function setupStep({ tool, input, personal, transfer, interruptsDns }: Suggestion) {
  if (personal || transfer || interruptsDns) return false;
  if (tool === 'control_app') return input.action === 'start' || input.action === 'restart';
  if (tool === 'change_app_settings' && isRecord(input.settings)) {
    const settings = Object.entries(input.settings);
    return (
      settings.length > 0 &&
      settings.every(([key, value]) => ['LANG', 'TZ'].includes(key) && typeof value === 'string' && /^[\w][\w.+-]*(?:\/[\w][\w.+-]*)*$/.test(value))
    );
  }
  return tool === 'app_request' && setupRequest(input);
}

export function setupTarget(suggestion: Suggestion) {
  const { input, plan, tool } = suggestion;
  const [target] = plan.targets;
  if (!target || target.app !== input.app || plan.targets.length !== 1 || !setupStep(suggestion)) return;
  if (tool === 'app_request' && (!plan.mainPort || (input.port ?? plan.mainPort) !== plan.mainPort)) return;
  return target;
}

type Grant = { target: Target; answer: string; era: string; server?: string; pairing?: string };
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
    grants.push({ target, answer: message.id, era: suggestion.era, server: suggestion.remote?.id, pairing: suggestion.remote?.pairing });
    this.installs.set(message, grants);
  }
  includes(message: AssistantMessage, suggestion: Suggestion, target: Target | undefined, secrets?: Secrets) {
    if (
      !target ||
      requiresConfirmation(suggestion) ||
      (suggestion.remote && !setupStep(suggestion)) ||
      target.app !== suggestion.input.app ||
      !this.installs
        .get(message)
        ?.some(
          ({ target: old, answer, era, server, pairing }) =>
            answer === message.id &&
            server === suggestion.remote?.id &&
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
