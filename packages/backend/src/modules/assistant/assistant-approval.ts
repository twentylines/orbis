import { castAppUrn } from '@/common/helpers/app-helpers';
import type { MarketplaceService } from '../marketplace/marketplace.service';
import { isReview, reviews } from './assistant-appearance';
import { revisionOf } from '@/common/revision';
import { isRecord } from '@/common/values';
import type { AssistantAction, AssistantApproval } from '@runtipi/common/schemas/assistant';
import type { AgentApi } from '../agent-access/agent-api';
import type { Plan } from '../agent-access/agent-effects';
import { hideSecretLines, hidesSetting } from '../agent-access/agent-secrets';
import { agentTools, readApp, customApp } from '../agent-access/agent-tools';
import { describeAction } from './assistant-text';
import type { Suggestion } from './assistant-store';

const words = (value: string) => hideSecretLines(value).slice(0, 4000);
const secret = /pass(word|phrase)?|secret|credential|token|private.?key|api.?key|access.?key|salt/i;
const list = (value: unknown) => (Array.isArray(value) ? value : isRecord(value) ? Object.keys(value) : []);
function permissions(text: unknown, access: AssistantApproval['access']) {
  if (typeof text !== 'string') return;
  let compose: unknown;
  try {
    compose = JSON.parse(text);
  } catch {
    return;
  }
  if (!isRecord(compose) || (!isRecord(compose.services) && !Array.isArray(compose.services))) return;
  const services = Object.values(compose.services).filter(isRecord);
  if (!services.length) return;
  access.complete = true;
  for (const service of services) {
    for (const entry of list(service.volumes)) {
      if (typeof entry === 'string') access.folders.push(words(entry));
      else if (isRecord(entry))
        access.folders.push(words(`${entry.source ?? 'Volume'} → ${entry.target} (${entry.read_only ? 'read only' : 'read and write'})`));
      else access.complete = false;
    }
    for (const port of list(service.ports)) {
      if (typeof port === 'string' || typeof port === 'number') access.network.push(words(String(port)));
      else if (isRecord(port)) access.network.push(words(`${port.host_ip ?? 'All interfaces'}:${port.published} → ${port.target}`));
      else access.complete = false;
    }
    if (service.network_mode) access.network.push(words(String(service.network_mode)));
    if (service.privileged || service.devices || service.cap_add || service.extends || service.volumes_from) access.complete = false;
  }
}

export async function approval(
  id: string,
  suggestion: Suggestion,
  marketplace: MarketplaceService,
  api: AgentApi,
  subject?: AssistantAction['subject'],
): Promise<AssistantAction> {
  const { tool, input, plan, review = [] } = suggestion;
  const title = words(isReview(tool) ? `${reviews[tool]}: ${subject?.name}` : describeAction(tool, input, subject?.name));
  const manifest = tool === 'save_widget_draft' && isRecord(input.files) ? JSON.parse(String(input.files['widget.json'])) : null;
  const targetId = String(input.app ?? input.id ?? input.store ?? input.drive ?? manifest?.id ?? input.name ?? 'orbis');
  const kind: AssistantApproval['target']['kind'] = tool.includes('theme')
    ? 'theme'
    : tool.includes('widget')
      ? 'widget'
      : tool.includes('link')
        ? 'link'
        : tool.includes('app_store')
          ? 'store'
          : tool.includes('drive')
            ? 'drive'
            : tool.includes('overrides')
              ? 'file'
              : input.app || tool.includes('docker_app') || tool === 'create_custom_app'
                ? 'app'
                : 'server';
  const target = { kind, id: targetId, name: words(subject?.name ?? (kind === 'server' ? 'Orbis' : targetId)) };
  const access: AssistantApproval['access'] = { network: [], folders: [], addresses: [], complete: true };
  const hidden = new Set<string>();
  let state: unknown = null;
  const rows: Plan['effects'] = [...review, ...plan.effects];
  if (typeof input.app === 'string') {
    const { app, info, metadata } = await readApp(api, input.app);
    for (const field of info.form_fields ?? []) if (hidesSetting(field)) hidden.add(field.label || field.env_variable);
    const config = { ...app, ...(isRecord(app?.config) ? app.config : {}), ...(isRecord(input.settings) ? input.settings : {}) };
    if (config.exposed && typeof config.domain === 'string') access.addresses.push(words(config.domain));
    if (config.exposedLocal && typeof config.localSubdomain === 'string') access.addresses.push(words(config.localSubdomain));
    if (config.openPort === true) access.network.push(String(config.port ?? info.port));
    if (tool === 'control_app' || tool === 'change_app_settings' || tool === 'restore_app_backup' || tool === 'reset_app') {
      access.complete = false;
      const diff = await api.get('/apps/:urn/compose-diff', { urn: input.app }).catch(() => null);
      if (isRecord(diff)) permissions(diff.current, access);
    }
    state = {
      id: app?.id,
      version: app?.version,
      createdAt: app?.createdAt,
      status: app?.status,
      settings: config,
      settingsRevision: app?.settingsRevision,
      repository: metadata.repository,
      custom: metadata.hasCustomConfig,
    };
    if (tool === 'set_app_overrides') {
      const saved = (await api.get('/user-config/:urn', { urn: input.app })) as { dockerCompose?: string; appEnv?: string };
      for (const [label, previous, next] of [
        ['Compose changes', saved.dockerCompose, input.compose],
        ['Environment changes', saved.appEnv, input.env],
      ] as const) {
        const row = rows.find((r) => r.label === label);
        if (row && typeof next === 'string') rows[rows.indexOf(row)] = { label, value: `${words(previous || 'Empty')} → ${words(next || 'Empty')}` };
      }
      access.complete = false;
    }
    if (tool === 'install_app') {
      access.complete = false;
      const source = await marketplace.getSourceDockerComposeYaml(castAppUrn(input.app)).catch(() => null);
      if (source?.content) {
        permissions(JSON.stringify(source.content), access);
        state = { state, compose: source.content };
      }
    }
    if (tool === 'update_app') {
      const version = rows.findIndex((row) => row.label === 'Version');
      const next = metadata.latestDockerVersion;
      const known = typeof next === 'string' && next.trim() && !/^latest$/i.test(next.trim()) ? next : undefined;
      if (version >= 0) rows[version] = { label: 'Version', value: `${info.version} → ${known ?? 'Version unavailable'}` };
      access.complete = false;
      const diff = await api.get('/apps/:urn/compose-diff', { urn: input.app }).catch(() => null);
      if (isRecord(diff)) {
        permissions(diff.new, access);
        state = { state, compose: diff.new, custom: metadata.hasCustomConfig };
      }
    }
  }
  if (tool === 'uninstall_app') {
    access.network = [];
    access.folders = [];
    access.addresses = [];
  }
  if (tool === 'create_custom_app') {
    access.complete = false;
    permissions(JSON.stringify(customApp(input).config), access);
  }
  if (tool === 'approve_widget' && rows.some((r) => r.label === 'Reads from')) {
    access.complete = false;
    access.network.push('Only the source you approve in the widget review');
  }
  if (typeof input.app === 'string' && tool !== 'uninstall_app' && isRecord(state) && state.custom) access.complete = false;
  const details = rows.map(({ label, value }) => {
    const hide = hidden.has(label) || secret.test(label);
    const safe = hide && value !== 'Made by Orbis' ? '[hidden]' : words(value);
    const after = safe.split(' → ').at(-1) ?? safe;
    if (!['None', 'Empty'].includes(after)) {
      if (['Reads from', 'Internet address', 'Local address', 'Address'].includes(label)) access.addresses.push(after);
      if (label === 'Port open on this network') access.network.push(after);
    }
    return { label: words(label), value: safe };
  });

  access.addresses = [...new Set(access.addresses)];
  access.network = [...new Set(access.network)];
  const changes = details
    .filter(
      ({ label, value }) =>
        label !== 'App' &&
        label !== 'Everything else' &&
        label !== 'Used' &&
        label !== 'While it runs' &&
        !value.endsWith(', as now') &&
        !/^Stay(s)?( |$)/.test(value),
    )
    .map(({ label, value }) => {
      const at = value.indexOf(' → ');
      return { label, before: at < 0 ? null : value.slice(0, at), after: at < 0 ? value : value.slice(at + 3) };
    })
    .filter((row) => row.before !== row.after);
  if (tool === 'control_app') changes.push({ label: 'Action', before: null, after: String(input.action) });
  if (tool === 'uninstall_app') changes.push({ label: 'Installed', before: 'Yes', after: 'No' });
  if (tool === 'install_app') changes.push({ label: 'Installed', before: 'No', after: 'Yes' });
  const restart =
    input.action === 'restart' ||
    ['restart_server', 'install_orbis_update', 'update_app', 'update_all_apps', 'restore_app_backup', 'reset_app'].includes(tool);
  const disconnect = ['restart_server', 'install_orbis_update', 'activate_theme', 'change_network', 'sign_out'].includes(tool);
  const dataLoss = ['uninstall_app', 'reset_app', 'restore_app_backup', 'delete_app_backup', 'remove_docker_app', 'save_widget_draft'].includes(tool);
  const irreversible =
    (tool === 'install_theme' && rows.some((r) => r.label === 'Installed version' && !r.value.startsWith('None → '))) ||
    dataLoss ||
    agentTools[tool]?.destructive === true;
  const downtime = restart || input.action === 'stop' || ['back_up_app', 'uninstall_app', 'remove_docker_app'].includes(tool);
  const warnings: string[] = [];
  if (disconnect) warnings.push('You may lose the connection. Reopen this conversation when Orbis returns.');
  if (downtime) warnings.push(restart ? 'This restarts the target and interrupts access.' : 'Access stops while this runs.');
  if (dataLoss) warnings.push('Data will be deleted or replaced.');
  if (irreversible) warnings.push('Orbis cannot undo this automatically.');
  if (!access.complete) warnings.push('Orbis could not verify all network and folder access.');
  const effects = { restart, downtime, dataLoss, irreversible, disconnect, warnings };
  const revision = revisionOf({ tool, input, plan, target, state, access });
  return {
    type: 'action',
    id,
    title,
    subject: subject ? { ...subject, name: words(subject.name) } : undefined,
    details,
    destructive: irreversible,
    state: 'waiting',
    at: Date.now(),
    approval: { tool, target, changes, access, effects, revision },
  };
}
