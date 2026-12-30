import { naming } from './look-tools';
import { isRecord } from '@/common/values';
import { themeTopics } from '@runtipi/common/schemas/theme/guide';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';
import type { Tool } from './agent-tools';

type Item = Record<string, unknown>;
const id = { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', description: 'id from list_themes' } as const;
const files = {
  type: 'object',
  description:
    'The complete text of each file, by its path: theme.json, theme.css, templates/<name>.html, assets/<name>.svg. Other pictures, fonts and sounds the theme already has are kept.',
} as const;
const version = { type: 'string', enum: ['draft', 'installed'], description: 'installed, if left out' } as const;
/** An answer is cut off at 60,000 characters, so long texts come in pieces that fit with everything around them. */
const piece = 40_000;

const pick = (item: Item, names: readonly string[]) =>
  Object.fromEntries(names.filter((name) => item[name] !== undefined && item[name] !== null).map((name) => [name, item[name]]));
const texts = (value: unknown) => {
  const given = isRecord(value) ? value : {};
  const wrong = Object.entries(given).find(([, text]) => typeof text !== 'string')?.[0];
  if (wrong !== undefined) throw new ToolError(`"files.${wrong}" must be text.`);
  return given;
};

const onto = {
  type: 'object',
  description:
    'Send only the changed files: all others are taken from this theme. A file that is sent replaces the whole old one, so add rules with addCss.',
  properties: { id, version: { type: 'string', enum: ['draft', 'installed'] } },
  required: ['id', 'version'],
} as const;

const styles = {
  addCss: { type: 'string', maxLength: 100_000, description: 'New rules for the end of theme.css. Everything else in it stays. Needs onto.' },
  rewrite: { type: 'boolean', description: 'Only for a completely different design: theme.css may lose most of its rules.' },
} as const;

type Pack = { version: string; digest: string; files: Record<string, string>; others: Item[] };
const readPack = (api: AgentApi, input: Item) =>
  api.get('/themes/packages/:id/files', { id: input.id }, { version: String(input.version ?? 'installed') }) as Promise<Pack>;

export const themeTools: Record<string, Tool> = {
  clone_theme: {
    access: 'full',
    prepares: true,
    title: 'Make a separate theme draft',
    description:
      'Only when colours and wallpaper cannot do it. Copy an installed theme with the colours that show to a new draft. Read the rules of a part with get_theme version draft and find. Then check_theme and save_theme_draft with addCss for the new rules, onto {id,version:"draft"} and replaces from the copy, then install_theme and choose_look. Only after that change_colours for its colours.',
    input: { from: id, ...naming },
    required: ['from'],
    run: async ({ from, name }, { api }) => {
      const worn = await api.get('/themes/mine').catch(() => null);
      const scheme = isRecord(worn) && worn.theme === from ? worn.scheme : null;
      const saved = (await api.post('/themes/drafts/clone', {}, { from, name, scheme })) as Item;
      return {
        ...saved,
        next: 'This draft is not in use yet. Add rules with save_theme_draft, then install_theme and choose_look. Change its colours with change_colours after that, without name.',
      };
    },
  },
  list_themes: {
    access: 'view',
    title: 'Themes',
    description: 'The installed themes, the drafts that wait for a person, and what is or may soon be public.',
    run: async (_input, { api }) => {
      const [installed, drafts, publishing] = (await Promise.all([api.get('/themes'), api.get('/themes/drafts'), api.get('/themes/publishing')])) as [
        { themes: Item[]; problem: string | null },
        { drafts: Item[] },
        Item,
      ];
      return {
        ...pick(installed, ['problem']),
        themes: installed.themes.map((theme) =>
          pick(theme, ['id', 'name', 'version', 'author', 'description', 'licence', 'source', 'withdrawn', 'problem', 'update']),
        ),
        drafts: drafts.drafts,
        publishing: pick(publishing, ['available', 'problem', 'waiting', 'sent', 'themes']),
      };
    },
  },
  get_theme_guide: {
    access: 'view',
    title: 'Theme guide',
    description:
      'How to write a theme, in short. Read it first, without a topic: the files, how they work together and a complete example. Then only the topics you need.',
    input: { topic: { type: 'string', enum: Object.keys(themeTopics) } },
    run: ({ topic }, { api }) => api.get('/themes/guide', {}, topic === undefined ? {} : { topic: String(topic) }),
  },
  get_theme: {
    access: 'view',
    title: 'Theme files',
    description:
      'The text files of one theme, installed or as a draft, and the digest of this version. Files under more are too long for one answer: read each with file, and go on with from until next is null.',
    input: {
      id,
      version,
      file: { type: 'string', maxLength: 200, description: 'Read only this file' },
      from: { type: 'integer', minimum: 0, description: 'next from the answer before' },
      find: { type: 'string', maxLength: 80, description: 'Only the rules of theme.css with this text, such as part="button' },
    },
    required: ['id'],
    run: async (input, { api }) => {
      const { files: all, others, ...pack } = await readPack(api, input);
      if (input.find !== undefined) {
        const rules = (all['theme.css'] ?? '').split(/(?<=^\})\s*\n/m).filter((rule) => rule.includes(String(input.find)));
        const text = rules.join('\n');
        return { ...pack, rules: text.slice(0, piece), ...(text.length > piece ? { cut: 'Search for something more exact.' } : {}) };
      }
      if (input.file !== undefined) {
        const text = Object.hasOwn(all, String(input.file)) ? all[String(input.file)] : undefined;
        if (text === undefined) throw new ToolError(`This theme has no text file "${input.file}". It has ${Object.keys(all).join(', ')}.`);
        const from = Number(input.from ?? 0);
        const next = from + piece < text.length ? from + piece : null;
        return { ...pack, file: input.file, text: text.slice(from, from + piece), next };
      }
      let room = piece;
      const whole: Item = {};
      const more: Item[] = [];
      for (const [name, text] of Object.entries(all).sort(([, a], [, b]) => a.length - b.length)) {
        room -= JSON.stringify(text).length;
        if (room >= 0) whole[name] = text;
        else more.push({ name, characters: text.length });
      }
      return { ...pack, files: whole, ...(more.length ? { more } : {}), others };
    },
  },
  check_theme: {
    access: 'view',
    title: 'Theme check',
    description: 'Finds the mistakes in a theme. Saves nothing.',
    input: { files, onto, ...styles },
    run: async (input, { api }) => pick((await api.post('/themes/check', {}, { ...input, files: texts(input.files) })) as Item, ['ok', 'messages']),
  },
  save_theme_draft: {
    access: 'manage',
    outside: true,
    title: 'Save a theme as a draft',
    description:
      'Saves a theme as a draft. gone names text files of the version before that were not sent and are no longer part of it. It can then be installed in Orbis or with install_theme. To change a draft a person saved, read it with get_theme and pass its digest as replaces.',
    input: { files, onto, ...styles, replaces: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'digest from get_theme' } },
    run: async (input, { api }) => {
      const saved = (await api.post('/themes/drafts', {}, { ...input, files: texts(input.files) })) as Item;
      return saved.saved
        ? { ...saved, next: 'With Full Control, use review_theme_draft and install_theme. Otherwise ask the person to install it in Orbis.' }
        : saved;
    },
  },
  publish_theme: {
    access: 'manage',
    outside: true,
    right: 'publish-themes',
    title: 'Ask to publish a theme',
    description:
      'Only when the user asks for it: prepares an installed theme for the theme store and asks a person to confirm it. Nothing is public before a person has seen exactly this version in Orbis and said yes.',
    input: {
      id,
      notes: { type: 'string', maxLength: 2000, description: 'What is new in this version. Taken from changes in theme.json, if left out' },
    },
    required: ['id'],
    run: async (input, { api }) => {
      const asked = (await api.post('/themes/publishing/:id/request', { id: input.id }, pick(input, ['notes']))) as Item;
      return { ...asked, next: 'Nothing is public yet. A person has to look at it in Orbis and confirm it.' };
    },
  },
};
