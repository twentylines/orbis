import { isFileTool, siteOf } from './assistant-file-tools';
import { publishedPorts } from '../docker/published-ports';
import { actionFor } from '../agent-access/orbis-actions';
import { firstSetup } from './assistant-setup';
import { rootWarning } from './assistant-command';
import { backupRequired } from './assistant-policy';
import { isAppTool, commandCode } from './assistant-apps';
import { isPower, powerActions } from './assistant-power';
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
import { lookTitle } from './look-title';
import type { Suggestion } from './assistant-store';

const words = (value: string) => hideSecretLines(value).slice(0, 4000);
const secret = /pass(word|phrase)?|secret|credential|token|private.?key|api.?key|access.?key|salt/i;
const list = (value: unknown) => (Array.isArray(value) ? value : isRecord(value) ? Object.keys(value) : []);
function versionOf(value: unknown) {
  return typeof value === 'string' && value.trim() && !/^latest$/i.test(value.trim()) ? words(value.trim()) : undefined;
}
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
        access.folders.push(
          words(
            `${entry.source ?? entry.hostPath ?? 'Volume'} → ${entry.target ?? entry.containerPath} (${entry.read_only || entry.readOnly ? 'read only' : 'read and write'})`,
          ),
        );
      else access.complete = false;
    }
    for (const port of [...list(service.ports), ...list(service.addPorts)]) {
      if (typeof port === 'string' || typeof port === 'number') access.network.push(words(String(port)));
      else if (isRecord(port)) {
        const protocol = port.protocol ?? (port.udp ? (port.tcp ? 'tcp+udp' : 'udp') : undefined);
        access.network.push(
          words(
            `${port.host_ip ?? port.interface ?? 'All interfaces'}:${port.published ?? port.hostPort ?? 'automatic'} → ${port.target ?? port.containerPort}${protocol ? `/${protocol}` : ''}`,
          ),
        );
      } else access.complete = false;
    }
    const mode = service.network_mode ?? service.networkMode;
    if (mode) access.network.push(words(String(mode)));
    if (service.privileged) access.privileged = true;
    if (service.privileged || service.devices || service.cap_add || service.capAdd || service.extends || service.volumes_from)
      access.complete = false;
  }
  return compose;
}

export async function approval(
  id: string,
  suggestion: Suggestion,
  marketplace: MarketplaceService,
  api: AgentApi,
  about?: AssistantAction['subject'],
): Promise<AssistantAction> {
  const { tool, input, plan, review = [] } = suggestion;
  const power = isPower(tool) ? powerActions[tool] : undefined;
  const server = tool === 'run_on_server';
  const rootCommand = server && input.access === 'root';
  const drawn = lookTitle(plan.look, input);
  const subject = drawn.subject ?? about;
  const title =
    tool === 'read_file' && input.url
      ? `Open ${siteOf(input.url)}`
      : server
        ? rootCommand
          ? 'Run as root on server'
          : input.access === 'repair'
            ? 'Repair server'
            : 'Inspect server'
        : (power?.title ??
          words(drawn.title ?? (isReview(tool) ? `${reviews[tool]}: ${subject?.name}` : describeAction(tool, input, subject?.name))));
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
  const target = power
    ? { kind: 'server' as const, id: tool.endsWith('_server') ? 'server' : 'orbis', name: tool.endsWith('_server') ? 'Server' : 'Orbis' }
    : { kind, id: targetId, name: words(subject?.name ?? (kind === 'server' ? 'Orbis' : targetId)) };
  const access: AssistantApproval['access'] = { network: [], folders: [], addresses: [], complete: true };
  const hidden = new Set<string>();
  let state: unknown = null;
  const rows: Plan['effects'] = power
    ? [
        { label: 'What stops', value: power.effect },
        { label: 'How to return', value: power.resume },
      ]
    : [...review, ...plan.effects];
  if (backupRequired(tool)) {
    const index = rows.findIndex((row) => row.label === 'Backup first');
    rows.splice(index < 0 ? rows.length : index, index < 0 ? 0 : 1, { label: 'Backup first', value: 'Required. Stop if the backup fails.' });
  }
  if (!suggestion.filePeer && typeof input.app === 'string') {
    const { app, info, metadata } = await readApp(api, input.app);
    for (const field of info.form_fields ?? []) if (hidesSetting(field)) hidden.add(field.label || field.env_variable);
    const config = { ...app, ...(isRecord(app?.config) ? app.config : {}), ...(isRecord(input.settings) ? input.settings : {}) };
    if (config.exposed && typeof config.domain === 'string') access.addresses.push(words(config.domain));
    if (config.exposedLocal && typeof config.localSubdomain === 'string') access.addresses.push(words(config.localSubdomain));
    if (tool !== 'install_app' && config.openPort === true) access.network.push(String(config.port ?? info.port));
    if (tool === 'control_app' || tool === 'change_app_settings' || tool === 'restore_app_backup' || tool === 'reset_app') {
      access.complete = false;
      const diff = await api.get('/apps/:urn/compose-diff', { urn: input.app }).catch(() => null);
      const compose = isRecord(diff) && permissions(diff.current, access);
      if (tool === 'control_app' && (input.action === 'stop' || input.action === 'restart'))
        suggestion.interruptsDns =
          (config.openPort === true && Number(config.port ?? info.port) === 53) ||
          publishedPorts(compose).some(({ port, end, address }) => port <= 53 && (end ?? port) >= 53 && !/^(127\.|::1$)/.test(address));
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
      if (info.catalog_format === 'umbrel') suggestion.personal = true;
      access.complete = false;
      const source = await marketplace.getSourceDockerComposeYaml(castAppUrn(input.app)).catch(() => null);
      if (source?.content) {
        permissions(JSON.stringify(source.content), access);
        state = { state, compose: source.content };
      }
    }
    if (tool === 'update_app') {
      const version = rows.findIndex((row) => row.label === 'Version');
      let next = versionOf(metadata.latestDockerVersion);
      if (!next) {
        const config = await api.get('/apps/:urn/config-diff', { urn: input.app }).catch(() => null);
        if (isRecord(config) && typeof config.new === 'string') {
          try {
            next = versionOf(JSON.parse(config.new)?.version);
          } catch {
            next = undefined;
          }
        }
      }
      if (version >= 0)
        rows[version] = { label: 'Version', value: `${versionOf(info.version) ?? 'Version unavailable'} → ${next ?? 'Version unavailable'}` };
      access.complete = false;
      const diff = await api.get('/apps/:urn/compose-diff', { urn: input.app }).catch(() => null);
      if (isRecord(diff)) {
        const incoming = permissions(diff.new, access);
        state = { state, current: diff.current, compose: diff.new, custom: metadata.hasCustomConfig };
        const previous: AssistantApproval['access'] = { network: [], folders: [], addresses: [], complete: false };
        if (incoming && permissions(diff.current, previous)) {
          const next: AssistantApproval['access'] = { network: [], folders: [], addresses: [], complete: false };
          permissions(diff.new, next);
          for (const key of ['folders', 'network'] as const) {
            const removed = previous[key].filter((item) => !next[key].includes(item));
            const added = next[key].filter((item) => !previous[key].includes(item));
            if (removed.length || added.length)
              rows.push({
                label: key === 'folders' ? 'Folders' : 'Network',
                value: `${removed.join(', ') || 'None'} → ${added.join(', ') || 'None'}`,
              });
          }
        }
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
  const details = rows.map(({ label, value, drawn, names }) => {
    const hide = hidden.has(label) || secret.test(label);
    const safe = hide && value !== 'Made by Orbis' ? '[hidden]' : words(value);
    const after = safe.split(' → ').at(-1) ?? safe;
    if (!['None', 'Empty'].includes(after)) {
      if (['Reads from', 'Internet address', 'Local address', 'Address'].includes(label)) access.addresses.push(after);
      if (label === 'Port open on this network') access.network.push(after);
    }
    return { label: words(label), value: safe, ...(drawn && { drawn }), ...(names && { names: names.map(words) }) };
  });

  for (const name of new Set([...JSON.stringify(input).matchAll(/\{\{secret:([\w-]+)\}\}/g)].map((match) => match[1]))) {
    details.push({ label: 'Private value', value: `{{secret:${name}}} → ${input.app ?? 'Server'}` });
  }
  access.addresses = [...new Set(access.addresses)];
  access.network = [...new Set(access.network)];
  const changes: AssistantApproval['changes'] = details
    .filter(
      ({ label, value }) =>
        (tool !== 'update_app' || label !== 'Backups that are kept') &&
        label !== 'What stops' &&
        label !== 'How to return' &&
        label !== 'App' &&
        label !== 'Everything else' &&
        label !== 'Used' &&
        label !== 'While it runs' &&
        !value.endsWith(', as now') &&
        !/^Stay(s)?( |$)/.test(value),
    )
    .map(({ label, value, drawn, names }) => {
      const at = value.indexOf(' → ');
      return {
        label,
        before: at < 0 ? null : value.slice(0, at),
        after: at < 0 ? value : value.slice(at + 3),
        ...(drawn && { drawn }),
        ...(names && { names }),
      };
    })
    .filter((row) => row.before !== row.after);
  if (tool === 'control_app') changes.push({ label: 'Action', before: null, after: String(input.action) });
  if (tool === 'uninstall_app') changes.push({ label: 'Installed', before: 'Yes', after: 'No' });
  if (tool === 'install_app') {
    changes.push({ label: 'Installed', before: 'No', after: 'Yes' });
    if (
      !plan.seen &&
      !plan.targets.length &&
      !suggestion.personal &&
      access.complete &&
      access.folders.every((folder) => /^\$\{APP_DATA_DIR\}\/[^: ]+(?:[: ]|$)/.test(folder) && !folder.includes('..'))
    )
      changes.push(firstSetup(target.name));
  }
  if (power) changes.push({ label: 'Power', before: 'Running', after: power.title });
  const named = tool === 'run_orbis_action' ? actionFor(input) : undefined;
  const restart =
    (named &&
      ['reset_server', 'restore_system_backup', 'memory_lane_restore_server', 'app_data_move', 'app_data_settle'].includes(String(input.action))) ||
    tool === 'restart_orbis' ||
    input.action === 'restart' ||
    ['restart_server', 'install_orbis_update', 'update_app', 'update_all_apps', 'restore_app_backup', 'reset_app'].includes(tool);
  const disconnect =
    (named && (restart || ['change_password', 'change_username'].includes(String(input.action)))) ||
    Boolean(power) ||
    (tool === 'set_server_settings' &&
      ['port', 'sslPort', 'listenIp', 'internalIp', 'domain', 'localDomain', 'forwardAuthUrl', 'dnsIp', 'trustedProxyIps'].some(
        (key) => key in input,
      )) ||
    ['restart_server', 'install_orbis_update', 'activate_theme', 'change_network', 'sign_out'].includes(tool);
  const dataLoss =
    !!named?.loss ||
    ['uninstall_app', 'reset_app', 'restore_app_backup', 'delete_app_backup', 'remove_docker_app', 'save_widget_draft'].includes(tool);
  const irreversible =
    (tool === 'install_theme' && rows.some((r) => r.label === 'Installed version' && !r.value.startsWith('None → '))) ||
    (dataLoss && input.action !== 'restore_settings_backup') ||
    (!named && !power && !plan.look && agentTools[tool]?.destructive === true);
  const downtime =
    Boolean(power) ||
    restart ||
    input.action === 'stop' ||
    (['back_up_app', 'back_up_to_memory_lane'].includes(tool) && plan.downtime !== false) ||
    ['uninstall_app', 'remove_docker_app'].includes(tool);
  const warnings: string[] = [];
  if (rootCommand) warnings.push(rootWarning);
  if (server) warnings.push('Closing this page does not stop an approved command.');
  if (disconnect) warnings.push('You may lose the connection. Reopen this conversation when Orbis returns.');
  if (tool === 'update_all_apps') warnings.push('Your apps are not available for a moment.');
  else if (tool === 'uninstall_app' || tool === 'remove_docker_app') warnings.push(`${target.name} stops and is removed.`);
  else if (input.action === 'stop') warnings.push(`${target.name} stops until you start it again.`);
  else if (tool === 'back_up_to_memory_lane' && downtime) warnings.push('All running apps stop during the backup.');
  else if (downtime && !power) warnings.push(`${target.name} is not available ${restart ? 'for a moment' : 'while this runs'}.`);
  if (suggestion.interruptsDns) warnings.push('Devices using this app for DNS lose name lookups until it starts again.');
  if (input.action === 'memory_lane_restore_app') warnings.push('The app stops for a moment.');
  const lost = details.some(({ label, value }) => label === 'Safety copy' && value.startsWith('None'));
  if (lost) warnings.push('There is no way back. Orbis cannot make a safety copy, so what is there now is lost for good.');
  else if (dataLoss) warnings.push('Data will be deleted or replaced.');
  if (irreversible && !lost) warnings.push('Orbis cannot undo this automatically.');
  if (!access.complete) warnings.push('Orbis could not verify all network and folder access.');
  const effects = { restart, downtime, dataLoss, irreversible, disconnect, warnings };
  const revision = revisionOf({ tool, input, plan, target, state, access, changes, interruptsDns: suggestion.interruptsDns });
  return {
    type: 'action',
    id,
    title,
    ...(isAppTool(tool) && !isFileTool(tool) ? { code: commandCode(input) } : {}),
    subject: subject ? { ...subject, name: words(subject.name) } : undefined,
    details,
    ...(rootCommand && { rootCommand }),
    destructive: rootCommand || Boolean(power) || irreversible,
    state: 'waiting',
    at: Date.now(),
    approval: { tool, target, changes, access, effects, revision, ...(plan.look && { look: plan.look }) },
  };
}
