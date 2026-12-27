import { answerViewLimits } from '@runtipi/common/schemas/theme/answer-view';
import { actionFor } from '../agent-access/orbis-actions';
import { jellyfinClient, privateName } from './assistant-secrets';
import { appTools } from './assistant-apps';
import { viewSources, writtenKinds } from './assistant-view-sources';
import { assistantPages, type AssistantRequest, type AssistantSteps } from '@runtipi/common/schemas/assistant';
import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { checkInput, objectSchema, ToolError, type ToolInput } from '../agent-access/agent-input';

const label = { type: 'string', pattern: '\\S', maxLength: 240 } as const;
const name = { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_-]{0,47}$' } as const;
const app = { type: 'string', pattern: '^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$' } as const;
const forServer = { type: 'string', maxLength: 64, description: 'Paired server id for this app. Omit for this server.' } as const;
const flag = { type: 'boolean' } as const;
export type InsideTool = { description: string; input: ToolInput; required: string[] };
export const dialogs: Record<string, InsideTool> = {
  ...appTools,
  open_page: {
    description:
      'Request an Orbis page for work that needs the person’s device, including passkeys, authenticator setup and file transfers. Never supply a URL.',
    input: { page: { type: 'string', enum: assistantPages } },
    required: ['page'],
  },
  show_view: {
    description:
      'Use source alone to read and draw in one call. For a disk use source "storage", optionally with folder or mount (storage). For custom bars or facts send title, kind and rows. Otherwise read tool.get_widget_guide topic "answer" for templates. Reuse id to replace.',
    input: {
      title: { ...label, maxLength: answerViewLimits.title },
      source: {
        type: 'string',
        enum: viewSources,
        description: 'running: only what runs now, with other Docker apps. apps: the state of every app, for problems or stopped ones.',
      },
      app: { ...app, description: 'Only this app, for the sources apps, running and addresses.' },
      kind: { type: 'string', enum: writtenKinds },
      rows: {
        type: 'array',
        maxItems: answerViewLimits.rows,
        items: { type: 'object' },
        description: 'For bars {title,value}, for facts {title,value,unit} and optional share in percent.',
      },
      unit: { type: 'string', enum: ['bytes', 'percent', 'rate', 'number', 'duration'], description: 'Of the values of bars.' },
      icon: { type: 'string' },
      template: { type: 'string', maxLength: answerViewLimits.template },
      server: {
        type: 'string',
        pattern: '\\S',
        maxLength: 64,
        description: 'For any source, use the paired server name or id, or "local" for this server.',
      },
      folder: { type: 'string', pattern: '^/', maxLength: 512, description: 'For source storage, e.g. /srv.' },
      storage: { type: 'string', maxLength: 4096, description: 'Disk mount. Without source, reuse a disk_use reading.' },
      data: { type: 'object' },
      types: { type: 'object', additionalProperties: { type: 'string' } },
      inputs: { type: 'object' },
      computed: { type: 'object', additionalProperties: { type: 'string' } },
      id: { type: 'string', maxLength: 36 },
    },
    required: [],
  },
  current_work: {
    description:
      'Current mode, steps and recent dashboard data including server, apps, look, last backup, warnings and updates where cached. Missing data is unknown.',
    input: {},
    required: [],
  },
  setup_guide: {
    description: 'First-run settings, app_request calls and verification for a named app. Use before installing. Omit app for all examples.',
    input: { app: label },
    required: [],
  },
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
      'Ask for missing preferences or private values only. Never offer permission as an option. For approval call the actual tool directly, or send tool and arguments here to run its checked plan.',
    input: {
      title: label,
      reason: label,
      tool: { type: 'string', pattern: '^[a-z_]+$' },
      arguments: { type: 'object' },
      forAction: {
        type: 'string',
        description: 'For privateFields returned by list_orbis_actions, supply the action name and fields with exactly those names.',
      },
      app,
      forServer,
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
    input: { app, name, forServer },
    required: ['app', 'name'],
  },
};
const guides = {
  adguard: `AdGuard Home. For DNS ad blocking install with settings {openPort:false} unless the person needs web access on the LAN. This closes only the web port. Orbis handles DNS port 53 conflicts at install. Leave NETWORK_INTERFACE out. Do not change the host resolver.
GET /control/status on the main port first. If running, protection_enabled and dns_port:53, it is already configured. Skip the wizard. Report the server LAN IP as the DNS address. Do not claim clients are using it.
Only for a redirect to install.html, verify GET /control/install/get_addresses. On the installer port (usually 3000), POST /control/install/configure json {web:{ip:"0.0.0.0",port:3000},dns:{ip:"0.0.0.0",port:53},username:"admin",password:ref}. Keep the mapped internal web port. POST /control/login json {name:"admin",password:ref} then GET /control/status.`,
  pihole:
    'Pi-hole v6. Install with settings {APP_PASSWORD:ref}. Verify with POST /api/auth json {password:ref}. Look for session.valid true. DNS uses port 53. Leave the host resolver alone.',
  jellyfin: `Jellyfin. GET /System/Info/Public. Only if StartupWizardCompleted is false, GET /Startup/Configuration and POST there with json {UICulture:"en-US",MetadataCountryCode:"US",PreferredMetadataLanguage:"en"} adjusted to the user's locale. GET /Startup/User then POST there with json {Name:"admin",Password:ref}. POST /Startup/RemoteAccess json {EnableRemoteAccess:false,EnableAutomaticPortMapping:false}. POST /Startup/Complete json {}. Expect 204 and verify StartupWizardCompleted true. Use headers {Authorization:'${jellyfinClient}'} for Startup requests.`,
  immich:
    'Immich. GET /api/server/config. Only when isInitialized is false, POST /api/auth/admin-sign-up json {email:theirEmail,name:theirName,password:ref}. Expect 201. Verify isInitialized true. Ask for a missing email.',
  nextcloud: `Nextcloud. Install with settings {NEXTCLOUD_ADMIN_USER:"admin",NEXTCLOUD_ADMIN_PASSWORD:ref} if the catalogue offers those fields. GET /status.php and verify installed true and maintenance false. Never reinstall over an existing account.`,
  vaultwarden:
    'Vaultwarden. VAULTWARDEN_ADMIN_PASSWORD, if offered, is for the administrative panel. Use a generated reference. Verify GET /alive and GET /api/config. Have the person create the vault in the HTTPS web client so the master password and encryption keys stay on their device.',
  homeassistant: `Home Assistant. GET /api/onboarding. Only if step user has done:false, POST /api/onboarding/users json {client_id:clientOrigin,name:"Admin",username:"admin",password:ref,language:"en"} using the user's own client origin ending in / and chosen name. Verify step user done:true. Finish any remaining home location, analytics and integration choices in the app.`,
  media: `qBittorrent: get_app_logs for temporary password. POST /api/v2/auth/login form username=admin and password=ref.
POST /api/v2/app/setPreferences form json=JSON.stringify({web_ui_password:newRef}). Log in again.
Sonarr and Prowlarr: read ApiKey from each config.xml. Send its reference as X-Api-Key.
Sonarr: /api/v3/downloadclient, implementation QBittorrent, configContract QBittorrentSettings, fields for host, port, useSsl, username, password, tvCategory.
Prowlarr: /api/v1/applications, implementation Sonarr, configContract SonarrSettings, syncLevel fullSync, fields for prowlarrUrl, baseUrl, apiKey (Sonarr), syncCategories.
Use fields as [{name,value}]. POST to path/test before saving with POST to path. Verify the returned id.`,
};
export function setupGuide(app: unknown) {
  const name =
    String(app ?? '')
      .split(':')[0]
      ?.toLowerCase()
      .replace(/[^a-z0-9]/g, '') ?? '';
  const key =
    name === 'adguardhome'
      ? 'adguard'
      : name === 'homeassistant1'
        ? 'homeassistant'
        : ['sonarr', 'prowlarr', 'qbittorrent'].includes(name)
          ? 'media'
          : name;
  const selected = name
    ? Object.hasOwn(guides, key)
      ? guides[key as keyof typeof guides]
      : 'Check the first-run page and installed version. Do not guess write paths.'
    : Object.values(guides).join('\n');
  return `Use the returned repository and fields or read get_app. Use app_request {app,method,path,json} on the internal port. Use app_places for ports. Replace ref with a generate_secret result for that app. Verify before writing and skip completed steps.\n${selected}`;
}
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
  const { app, forAction, forServer: _server, ...form } = input;
  if (
    input.tool !== undefined ||
    input.arguments !== undefined ||
    (Array.isArray(input.options) &&
      input.options.some(
        (option) =>
          /^(?:yes|no|ok|confirm|approve|allow|continue|go ahead|proceed|cancel|decline|deny|execute|run|investigate)\b/i.test(
            String(option?.label).trim(),
          ) || /^(?:yes|no|approve|allow|confirm|decline)$/i.test(option?.id),
      ))
  )
    throw new ToolError(
      'Orbis needs a checked action before asking for approval. Call the tool with its arguments directly. Use ask_person only for missing information.',
    );
  const part: AssistantRequest = {
    ...(form as Pick<AssistantRequest, 'title' | 'fields' | 'options'>),
    type: 'request',
    id: randomUUID(),
    at: Date.now(),
    state: 'waiting',
  };
  for (const field of part.fields ?? []) if (privateName(field.name) || privateName(field.label)) field.isSecret = true;
  if (forAction !== undefined) {
    const allowed = actionFor({ action: forAction }).privateFields;
    if (!allowed || app || part.options || !part.fields?.length || part.fields.some((field) => !allowed.includes(field.name)))
      throw new ToolError('Choose private fields for a single named action.');
    part.title = String(forAction).replaceAll('_', ' ');
    part.reason =
      forAction === 'reset_server'
        ? 'Enter RESET ORBIS to keep accounts, REMOVE ACCOUNTS to remove them, or ERASE DATA to erase app data.'
        : allowed.includes('digits')
          ? 'Compare the digits on both servers. Enter them only if they match.'
          : 'These private values can only be used for this Orbis action.';
    for (const field of part.fields) {
      field.isSecret = true;
      field.label = field.name.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);
      delete field.placeholder;
    }
  }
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
