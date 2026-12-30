import { sections } from './reference.js';
import { contractVersion, engineVersion, filesOf, pages, parts, templateNames } from './registry.js';
import { starterTheme } from './starter.js';

const families = [...new Set(Object.keys(parts).map((name) => name.split('.')[0]))].join(', ');
const example = Object.entries(starterTheme('green-hills', 'Green hills'))
  .map(([file, text]) => `${file}\n${text}`)
  .join('\n');

const start = () => `# Themes for Orbis (Daymoon Engine ${engineVersion})

A theme is a folder of text files. Orbis keeps what everything does, the theme decides how it looks, where it stands and how it opens.
For other colours alone nobody needs a new theme: an assistant changes them with change_colours, also those of an installed theme.
Each file is one layer. Only theme.json is required, and what a theme leaves out stays as Orbis draws it.

- theme.json: "api": ${contractVersion}, "id", "name", "version". Then as needed: "tokens" and "dark" (colours, corners, font), "schemes" (more colours to choose from),
  "presentation" (where bars, pages, categories and questions stand), "windows" (names and sizes), "limits", "motion", "icons", "sounds".
- theme.css paints parts. A part is a named piece of the screen, its states are attributes: [part="button"][primary][disabled].
- templates/<name>.html replaces one piece of Orbis: ${filesOf(templateNames.filter((name) => name !== 'widget'))}.
  topbar.html and dock.html are the bar above and the menu below the pages, shell.html is everything around them.
  <name> is a page (${pages.join(', ')}, app) or a category of one, such as settings.security.
- assets holds pictures, fonts and sounds. Drawings can be written as svg. Scripts and addresses outside the folder are refused.

A template is plain HTML with class="own-name" and these pieces, all by their public names:
- {server.name} writes a value, <if data="..."> asks for one, <repeat items="apps">{title}</repeat> goes through a list.
- <part name="button" action="open-page" target="settings">Settings</part> is a control. Orbis operates it.
- <module name="settings.security"/> is a piece of a page with everything it does. Modules a page template leaves out stay reachable under More.
- <slot name="..."/> is where Orbis puts what only it can draw, such as the sign-in form.

How much to change:
- Some pieces, such as new bars, a new Home or other cards: "presentation": { "base": "orbis" }. Everything the theme does not name stays the current Orbis,
  with its glass and animations. Start with the one template that is asked for.
- A design of its own: leave "base" out, write shell.html and a template for each page that matters, and give the pages their own colours, type and drawings.
  Nothing has to look like a desktop, a dashboard or like Orbis: a page can be a map, a newspaper or a dial.
Nobody sees the theme while it is written, so keep to sizes that fit 390 pixels as well as 1280, and ask the person how it looks after install_theme.

Part names begin with: ${families}.

${sections.uses()}

## Example, complete
${example}
## Steps
1. Read the topics you need. Names that are not in them do not exist.
${Object.entries(themeTopics)
  .map(([topic, about]) => `   - ${topic}: ${about}`)
  .join('\n')}
2. check_theme until "ok" is true. Every finding has the file, the line and what to do.
3. save_theme_draft. To change a theme, read it with get_theme and send only the changed files with "onto".
`;

const topics = {
  looks: {
    about: 'theme.json: tokens, colour schemes, presentation, movements, sizes, windows',
    of: ['tokens', 'schemes', 'choices', 'movements', 'sizes', 'windows'],
  },
  parts: { about: 'theme.css: every part with its states, and the rules for css', of: ['parts'] },
  templates: { about: 'templates: elements, which control belongs where, slots', of: ['templates', 'slots'] },
  data: { about: 'every value and list for templates', of: ['values', 'lists'] },
  actions: { about: 'everything a control can do', of: ['actions'] },
  modules: { about: 'the pieces of every page', of: ['modules'] },
  extras: { about: 'icons, sounds and the page in the theme store', of: ['icons', 'sounds', 'store'] },
} as const satisfies Record<string, { about: string; of: readonly (keyof typeof sections)[] }>;
export type ThemeTopic = keyof typeof topics;
export const themeTopics = Object.fromEntries(Object.entries(topics).map(([name, { about }]) => [name, about])) as Record<ThemeTopic, string>;
export const isThemeTopic = (topic: string): topic is ThemeTopic => Object.hasOwn(topics, topic);

/** What an AI reads before it writes a theme: how one is built, then only the names it needs. */
export const themeGuideText = (topic?: ThemeTopic) => (topic ? topics[topic].of.map((name) => sections[name]()).join('\n\n') : start());
