import { isRecord } from '@/common/values';
import type { AssistantAction, AssistantMode } from '@runtipi/common/schemas/assistant';
import type { Suggestion } from './assistant-store';

export function automatic(mode: AssistantMode, action: AssistantAction, suggestion: Suggestion, always: string[]) {
  const { tool, input, personal, transfer } = suggestion;
  if (personal) return false;
  if (mode === 'full') return true;
  if (transfer) return false;
  const access = action.approval?.access;
  const settings = isRecord(input.settings) ? input.settings : {};
  switch (tool) {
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
      if (input.method === 'DELETE' || /(?:delete|remove|purge|erase|reset|restore|uninstall|shutdown|reboot)/i.test(JSON.stringify(input)))
        return false;
      break;
    case 'run_in_app':
      if (/(?:\brm(?:dir)?\b|unlink|delete|remove|truncate|purge|erase|reset|restore|uninstall|shred|\bmkfs)/i.test(String(input.command)))
        return false;
      break;
    case 'write_app_file':
    case 'control_app':
    case 'save_link':
    case 'back_up_app':
    case 'refresh_app_stores':
      break;
    default:
      return false;
  }
  action.similar = action.title;
  return mode === 'auto' || always.includes(similarity(suggestion));
}

export function similarity({ tool, input, plan }: Suggestion) {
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
    isRecord(input.settings) ? Object.keys(input.settings).sort() : undefined,
  ]);
}

export const backupRequired = (tool: string) => ['uninstall_app', 'reset_app', 'restore_app_backup'].includes(tool);
