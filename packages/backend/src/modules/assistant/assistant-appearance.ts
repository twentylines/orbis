import { revisionOf } from '@/common/revision';
import { isRecord } from '@/common/values';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import type { AgentApi } from '../agent-access/agent-api';
import type { Plan } from '../agent-access/agent-effects';
import { ToolError } from '../agent-access/agent-input';

export const reviews = { install_theme: 'Install theme', activate_theme: 'Use theme', approve_widget: 'Review and use widget' };
export function isReview(tool: string): tool is keyof typeof reviews {
  return Object.hasOwn(reviews, tool);
}

async function theme(api: AgentApi, id: string) {
  if (id === 'orbis') return { name: 'Orbis', digest: 'orbis', version: 'Built in' };
  const { themes } = (await api.get('/themes')) as {
    themes: { id: string; name: string; digest: string; version: string; look: unknown; withdrawn: unknown }[];
  };
  const item = themes.find((t) => t.id === id);
  if (!item?.look || item.withdrawn)
    throw new ToolError(
      'No installed theme has this id, or it cannot be used any more. get_look lists every theme and preset, and choose_look chooses one by name.',
    );
  return item;
}

export async function appearance(tool: keyof typeof reviews, id: string, api: AgentApi) {
  let name: string;
  let digest: string;
  let replace: string | undefined;
  let state: unknown;
  const effects: Plan['effects'] = [];
  if (tool === 'activate_theme') {
    const current = (await api.get('/themes/mine')) as { theme: string | null; look?: { name: string } };
    const next = await theme(api, id);
    name = next.name;
    digest = next.digest;
    state = { current, digest };
    effects.push({ label: 'Your theme', value: `${current.look?.name ?? current.theme ?? 'Orbis'} → ${name}` });
  } else if (tool === 'install_theme') {
    const draft = (await api.get('/themes/drafts/:id', { id })) as {
      ok: boolean;
      name: string;
      digest: string;
      version: string;
      installed?: { digest: string; version: string } | null;
    };
    if (draft.installed) throw new ToolError('A theme already uses this id. Use clone_theme for a separate draft.');
    if (!draft.ok) throw new ToolError('Correct the theme before installing it.');
    name = draft.name;
    digest = draft.digest;

    state = { digest, installed: draft.installed };
    effects.push({ label: 'Installed version', value: `None → ${draft.version}` });
  } else {
    const draft = (await api.get('/widgets/drafts/:id', { id })) as {
      ok: boolean;
      digest: string;
      content?: { manifest?: { name: string } };
      source?: { app?: string; address?: string; path?: string };
    };
    if (!draft.ok) throw new ToolError('Correct the widget before using it.');
    name = draft.content?.manifest?.name ?? id;
    digest = draft.digest;
    const list = (await api.get('/widgets')) as { widgets: { id: string; active?: { digest: string } }[] };
    replace = list.widgets.find((w) => w.id === id)?.active?.digest;
    state = { digest, replace, source: draft.source };
    effects.push({ label: 'Widget', value: `${replace ? 'Current version' : 'Not in use'} → ${name}` });
    if (draft.source) effects.push({ label: 'Reads from', value: draft.source.address || [draft.source.app, draft.source.path].join('') });
  }
  return { subject: { name }, plan: { effects, targets: [], seen: revisionOf(state) }, appearance: { digest, ...(replace && { replace }) } };
}

export async function applied(action: AssistantAction, api: AgentApi) {
  const id = action.approval?.target.id;
  const digest = action.appearance?.digest;
  if (!id || !digest) return false;
  if (action.approval?.tool === 'approve_widget') {
    const active = await api.get('/widgets/own/:id/files', { id }, { version: 'active' });
    return isRecord(active) && active.digest === digest;
  }
  const installed = await theme(api, id);
  if (installed.digest !== digest) return false;
  if (action.approval?.tool === 'install_theme') return true;
  const current = await api.get('/themes/mine');
  return isRecord(current) && (current.theme ?? 'orbis') === id;
}
