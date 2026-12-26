import type { AssistantChoice, AssistantMode, AssistantModel, AssistantProgram, AssistantStatus } from '@runtipi/common/schemas/assistant';

export const modes: { id: AssistantMode; name: string; about: string }[] = [
  { id: 'ask', name: 'Ask', about: 'You allow every change.' },
  {
    id: 'auto',
    name: 'Auto',
    about: 'Installs and sets up apps by itself. Asks before it deletes, opens something to the internet or changes the server.',
  },
  { id: 'full', name: 'Full access', about: 'Never asks. Can delete apps and run any command on this server.' },
  { id: 'unattended', name: 'Unattended', about: 'Never asks, here and on every paired server that allows everything.' },
];
/** Without another server, unattended is the same as full access. */
export const modesFor = (paired: boolean, mode: AssistantMode) => modes.filter(({ id }) => id !== 'unattended' || paired || mode === id);
export const providerOf = (program: string) => program.split(':')[0] ?? '';
export const effortNames: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'X-high', max: 'Max' };
export const effortName = (effort: string) => effortNames[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
export const modelsOf = (program: AssistantProgram): AssistantModel[] =>
  program.models?.length ? program.models : [{ id: 'default', name: 'Default', efforts: [] }];
export const readyPrograms = (status: AssistantStatus | undefined) =>
  status?.programs.filter(({ state, chosen }) => state === 'ready' && chosen) ?? [];

const key = (userId: number) => `orbis-ask-choice:${userId}`;
export function savedChoice(userId: number): AssistantChoice | undefined {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key(userId)) ?? 'null');
    if (saved && typeof saved === 'object' && 'program' in saved && 'model' in saved && 'effort' in saved) {
      const { program, model, effort } = saved;
      if (typeof program === 'string' && typeof model === 'string' && typeof effort === 'string') return { program, model, effort };
    }
  } catch {
    // Without storage the server still remembers what was sent last.
  }
}
export function saveChoice(userId: number, choice: AssistantChoice) {
  try {
    localStorage.setItem(key(userId), JSON.stringify(choice));
  } catch {
    // It still holds for this visit.
  }
}

/** The first of these choices that is still offered, with only what its model can do. */
export function usableChoice(programs: readonly AssistantProgram[], wishes: readonly (AssistantChoice | undefined)[]) {
  for (const wish of wishes) {
    const program = programs.find(({ id }) => id === wish?.program);
    if (!wish || !program) continue;
    const model = modelsOf(program).find(({ id }) => id === wish.model) ?? modelsOf(program)[0];
    if (model) return { program, model, effort: model.efforts.includes(wish.effort) ? wish.effort : 'default' };
  }
  const [program] = programs;
  const model = program && modelsOf(program)[0];
  return program && model ? { program, model, effort: 'default' } : undefined;
}
export type UsableChoice = NonNullable<ReturnType<typeof usableChoice>>;
