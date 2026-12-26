import type { AssistantChoice, AssistantMode, AssistantModel, AssistantProgram, AssistantStatus } from '@runtipi/common/schemas/assistant';

export const modes: { id: AssistantMode; name: string; about: string }[] = [
  { id: 'ask', name: 'Ask', about: 'You allow every change.' },
  {
    id: 'auto',
    name: 'Auto',
    about: 'Installs and sets up apps by itself. Asks before it deletes, opens something to the internet or changes the server.',
  },
  { id: 'full', name: 'Full access', about: 'Everything on this server without asking. Repairs and root commands still ask.' },
  { id: 'unattended', name: 'Unattended', about: 'Full access here and on paired servers that allow it.' },
];
export const modesFor = (paired: boolean, mode: AssistantMode) => modes.filter(({ id }) => id !== 'unattended' || paired || mode === id);
export const providerOf = (program: string) => program.split(':')[0] ?? '';
export const effortNames: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'X-high', max: 'Max' };
export const effortName = (effort: string) => effortNames[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
export const modelsOf = (program: AssistantProgram): AssistantModel[] =>
  program.models?.length ? program.models : [{ id: 'default', name: 'Default', efforts: [] }];
export const readyPrograms = (status: AssistantStatus | undefined) =>
  status?.programs.filter(({ state, chosen }) => state === 'ready' && chosen) ?? [];

export const nameOf = ({ program, model }: Pick<UsableChoice, 'program' | 'model'>) => (model.id === 'default' ? program.name : model.name);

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

type Offer = Pick<AssistantStatus, 'programs' | 'choice' | 'mode'>;
const offerKey = (userId: number) => `orbis-ask-offer:${userId}`;
/** What could be chosen last, to name the model while the AI tools are read or cannot be read. */
export function savedOffer(userId: number): Offer | undefined {
  try {
    const saved: Offer | null = JSON.parse(localStorage.getItem(offerKey(userId)) ?? 'null');
    return saved?.programs.every(({ id, name, models }) => id && name && models?.every((model) => model.name && Array.isArray(model.efforts)))
      ? saved
      : undefined;
  } catch {
    return undefined;
  }
}
export function saveOffer(userId: number, { choice, mode, ...status }: AssistantStatus) {
  const programs = readyPrograms(status).map((program) => {
    const { id, name, company } = program;
    return { id, name, company, models: modelsOf(program), state: 'ready', chosen: true, hint: '' };
  });
  try {
    if (programs.length) localStorage.setItem(offerKey(userId), JSON.stringify({ programs, choice, mode }));
  } catch {
    // The model then has no name until the AI tools were read.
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

export const modeWarnings = {
  full: {
    title: 'It works without asking',
    text: 'It can change and delete apps on this server by itself. Repairs and commands as root still ask you.',
    allow: 'Allow full access',
  },
  unattended: {
    title: 'It works without asking, on all your servers',
    text: 'It can change and delete apps here and on paired servers by itself, also while you are away. Repairs and commands as root still ask you.',
    allow: 'Allow unattended',
  },
};
