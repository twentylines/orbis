import { scopeOf, listed, isFileTool, siteKey, siteOf } from './assistant-file-tools';
import { actionFor } from '../agent-access/orbis-actions';
import { onlyLook } from '../agent-access/desktop-changes';
import { isRecord } from '@/common/values';
import type { AssistantAction, AssistantMode } from '@runtipi/common/schemas/assistant';
import type { Suggestion } from './assistant-store';

function dangerous(text: string) {
  return (
    /(?:\b(?:rm(?:dir)?|dd|mv)\b|unlink|delete|remove|truncate|purge|erase|reset|restore|uninstall|shred|\bmkfs|shutdown|reboot|drop|wipe|destroy|flush|kill|(?:^|[^a-z])format)/i.test(
      text,
    ) ||
    (/\bfind\b/i.test(text) && /-exec(?:dir)?\b/i.test(text)) ||
    (/\b(?:curl|wget)\b/i.test(text) && /\|[^|;\n]*\b(?:ba|da|a|k|z|fi)?sh\b/i.test(text))
  );
}

export function dangerousRequest(input: Record<string, unknown>) {
  const request = JSON.stringify(input).replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  return dangerous(request);
}

const readers =
  /^(?:ls|cat|head|tail|grep|egrep|fgrep|wc|df|du|ps|id|whoami|date|uname|stat|find|pwd|uptime|free|printenv|readlink|realpath|cut|tr|jq|test|true)(?=\s|$)/;
/** Only what cannot write, send or start anything. Everything else inside an app is for a person in Auto. */
export function onlyReads(command: string) {
  const text = command.replace(/\s2>(?:&1|\/dev\/null)(?=\s|$)/g, ' ');
  if (/[<>`$\\\r\n(){}]/.test(text)) return false;
  return text.split(/&&|\|\||[;|]/).every((part) => {
    const words = part.replace(/["']/g, '').trim();
    if (/^find\s.*\s-(?:exec|ok|delete|fprint|fls)/.test(words) || /^date\s+(?:.*\s)?(?:-\w*s|--s|\d)/.test(words)) return false;
    return readers.test(words) && !words.includes('&');
  });
}

export function requiresConfirmation({ tool, input, transfer, remote, plan }: Suggestion) {
  if (tool === 'run_on_server' && (input.access !== 'read' || transfer || input.stdin !== undefined)) return true;
  if (remote) return remote.requiresConfirmation !== false;
  if (tool === 'install_app' && plan.seen) return true;
  if (tool === 'back_up_to_memory_lane' || tool === 'publish_theme' || (tool === 'update_app' && input.accessConfirmation)) return true;
  if (tool === 'run_orbis_action' && actionFor(input).human) {
    const reduction =
      isRecord(input.body) &&
      ((input.action === 'change_ai_right' && Object.keys(input.body).length === 1 && Object.values(input.body)[0] === false) ||
        (input.action === 'cluster_assistant_access' && input.body.assistantFrom === 'nobody'));
    if (!reduction) return true;
  }
  return isRecord(input.body) && input.body.acceptWithoutSafety === true;
}

export function automatic(mode: AssistantMode, action: AssistantAction, suggestion: Suggestion, always: string[]) {
  const { tool, input, personal, transfer } = suggestion;
  if (requiresConfirmation(suggestion) || (personal && mode !== 'unattended')) return false;
  if (isFileTool(tool)) {
    const scope = scopeOf(tool, input);
    const site = suggestion.sites?.find((s) => !always.includes(siteKey(s, suggestion.filePeer?.pairing)));
    if (site !== undefined && mode !== 'full' && mode !== 'unattended') {
      if (tool === 'read_file') action.similar = `opening ${site}`;
      return false;
    }
    if (scope === 'free' && !suggestion.filePeer) return true;
    if (tool !== 'offer_download' && tool !== 'save_file') {
      action.similar = scope === 'app' ? 'reading files of this app' : 'reading files on this server';
      if (always.includes(similarity(suggestion))) return true;
    }
    if (suggestion.filePeer?.ask) return listed(tool, input);
    if (mode === 'full' || mode === 'unattended') return true;
    if (mode === 'ask') return listed(tool, input);
    return scope !== 'server' || always.includes(similarity(suggestion));
  }
  if (tool === 'run_on_server') {
    if (suggestion.remote) return mode !== 'ask' && suggestion.remote.access === 'all';
    action.similar = 'This exact read-only command';
    return mode !== 'ask' || always.includes(similarity(suggestion));
  }
  if (suggestion.remote) return mode === 'unattended' && suggestion.remote.access === 'all';
  if (mode === 'full' || mode === 'unattended') return true;
  if (transfer || suggestion.interruptsDns) return false;
  const access = action.approval?.access;
  const settings = isRecord(input.settings) ? input.settings : {};
  switch (tool) {
    case 'back_up_app':
      if (suggestion.plan.downtime !== false) return false;
      break;
    case 'install_app':
      if (
        settings.openPort ||
        settings.exposed ||
        settings.exposedLocal ||
        settings.domain ||
        settings.localSubdomain ||
        !access?.complete ||
        access.network.length ||
        access.addresses.length ||
        access.folders.some((folder) => !/^\$\{APP_DATA_DIR\}\/[^: ]+(?:[: ]|$)/.test(folder) || folder.includes('..'))
      )
        return false;
      break;
    case 'change_app_settings':
      if (
        settings.port !== undefined ||
        settings.openPort ||
        settings.exposed ||
        settings.exposedLocal ||
        settings.domain ||
        settings.localSubdomain ||
        settings.isVisibleOnGuestDashboard ||
        settings.enableAuth === false ||
        settings.maxBackups !== undefined
      )
        return false;
      break;
    case 'app_request':
      if (dangerousRequest(input)) return false;
      break;
    case 'run_in_app':
      if (dangerous(String(input.command))) return false;
      break;
    case 'save_desktop_preferences':
      if (!onlyLook(input)) return false;
      break;
    case 'choose_look':
    case 'change_colours':
    case 'change_colour_presets':
    case 'change_windows':
    case 'change_home':
    case 'set_widget_layout':
    case 'change_bars':
    case 'set_wallpaper':
    case 'change_desktop_icons':
    case 'change_desktop_widgets':
    case 'write_app_file':
    case 'control_app':
    case 'save_link':
    case 'refresh_app_stores':
      break;
    default:
      return false;
  }
  action.similar = tool === 'run_in_app' ? 'this exact command' : action.title;
  return (mode === 'auto' && (tool !== 'run_in_app' || onlyReads(String(input.command)))) || always.includes(similarity(suggestion));
}

/** What Auto would not do alone is confirmed outside of a theme that nobody has reviewed. */
export const isSerious = (action: AssistantAction, suggestion: Suggestion) => !automatic('auto', { ...action }, suggestion, []);

export function similarity({ tool, input, plan, filePeer }: Suggestion) {
  if (tool === 'read_file' && input.url) return siteKey(siteOf(input.url), filePeer?.pairing);
  if (isFileTool(tool)) return JSON.stringify(['files', filePeer?.pairing, scopeOf(tool, input), input.app, plan.targets]);
  if (tool === 'run_on_server') return JSON.stringify([tool, input.access, input.command, input.timeout ?? 30, input.stdin]);
  return JSON.stringify([
    tool,
    plan.targets,
    input.app,
    input.id,
    input.action,
    input.service,
    input.port,
    input.method,
    input.path,
    input.command,
    input.user,
    ...(tool === 'app_request' ? [input.json, input.form, input.body, input.headers] : []),
    isRecord(input.settings) ? Object.keys(input.settings).sort() : undefined,
  ]);
}

export const backupRequired = (tool: string) => ['uninstall_app', 'reset_app', 'restore_app_backup'].includes(tool);
