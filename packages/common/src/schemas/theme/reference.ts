import {
  actions,
  contractVersion,
  data,
  engineVersion,
  filesOf,
  iconNames,
  idlePresentation,
  limits,
  lists,
  modules,
  ownLimits,
  pages,
  partInfo,
  parts,
  presentation,
  shellValues,
  slots,
  sounds,
  templateNames,
  tokens,
  type ModuleName,
  type PresentationName,
  valueInfo,
  widgetSizes,
  windowBars,
  windowFlights,
} from './registry.js';
import { moduleViews, plainTags, writings } from './template.js';
import { widgetReference } from './widget-guide.js';

const table = (rows: (readonly string[])[]) => rows.map((row) => `- ${row.filter(Boolean).join(': ')}`).join('\n');

/** Made from the registry, so that it is never out of date. */
export const sections = {
  about: () => `# Daymoon Engine — Orbis themes and widgets, version ${engineVersion}

A theme is a folder. Only theme.json is required, with api, id, name and version. Orbis finds the rest by name:
theme.css, templates/<name>.html and files in assets. A widget is a folder with widget.json, template.html, and widget.css if it needs one.
No scripts, no addresses outside the folder.
"api" is the Daymoon Engine the folder was made for: ${contractVersion}, or a version such as "1.2" in quotes when it uses names added in 1.2. Orbis with a
newer engine still shows it, and says what looks different. Orbis with an older one asks for an update first.
New in 1.1: progress.html with its values and actions, session.waking, login.first, session.reason reconnect, and the parts loading, lane, lane.moment, lane.timeline and lane.panel.
New in 1.2: widgets on the desktop, with the slot widgets, the parts desktop.widgets and desktop.widget, menu.widget.html, the dialog [add-widget], widget.title, widget.sizes, and the actions add-widget, size-widget, refresh-widget and remove-widget; the part desktop.selection, icon.count and bin.selected for choosing several icons.
New in 1.3: "uses", for names of a newer engine.
New in 1.4: "base", topbar.html and dock.html with page.title, page.icon and the slots search and dots, the parts topbar, topbar.item, topbar.search and taskbar.item, shell.html with pages that fill it, :root[page="..."], value on elements of your own, kind="primary", svg drawings, scroll() and view() for animation-timeline, and calm animations without end.`,
  uses: () => `## Names of a newer engine (theme.json "uses")
A theme can use names newer than its "api" and still work without them: list them under the engine that has them. Where Orbis does not have such a name,
only what names it is left out: the element with everything in it, the css rule, the token. <if uses="..."> with not says what stands there instead.
"api": "1.2", "uses": { "1.4": ["new.part"] }
<if uses="new.part"><part name="new.part"/></if><if uses="new.part" not><p>{server.name}</p></if>`,
  smallest: () => `## Smallest theme

theme.json
{
  "api": ${contractVersion},
  "id": "blue-hills",
  "name": "Blue hills",
  "version": "1.0.0",
  "tokens": { "accent": "#245edb", "radius": 3 }
}

theme.css
[part="window.title"][active] { background: linear-gradient(#0a5be0, #0a45b8); color: #fff }`,
  tokens: () => `## Tokens (theme.json "tokens", and "dark" for dark mode; in theme.css as var(--accent))
${table(Object.entries(tokens).map(([name, { type, about }]) => [name, `${type}. ${about}`]))}

More for theme.css, set by Orbis: ${Object.entries(shellValues)
    .map(([name, about]) => `var(--${name}) ${about}`)
    .join(' ')}`,
  schemes: () => `## Colour schemes (theme.json "schemes")
[{ "id": "sage", "name": "Sage", "tokens": { "accent": "#75854a" }, "dark": {}, "wallpaper": "assets/sage.webp" }]
Each changes only what it names. In theme.css: :root[scheme="sage"] { --own-name: value }. "wallpaper" also exists for the whole theme.`,
  choices: () => `## Choices (theme.json "presentation")
What differs on a small screen stands beside it, not inside: "presentation": { "pages": "window" }, "phone": { "pages": "page" }, "tablet": { "categories": "list" }.
${table(
  Object.entries(presentation)
    .filter(([name]) => !idlePresentation.includes(name as PresentationName))
    .map(([name, { about, values }]) => [name, `${values.join(' | ')}. ${about}`]),
)}
categories also takes one value per page: { "settings": "windows", "home": "icons" }.`,
  movements: () => `## Movements (theme.json "motion")
{ "window": "titlebar", "ms": 240 }
${table(Object.entries(windowFlights))}
Without "motion" it is "orbis". Your own animations in theme.css always work. Nobody sees any of them who asked for less motion.`,
  sizes: () => `## Own sizes of Orbis (theme.json "limits")
${table(Object.entries(ownLimits).map(([name, rule]) => [name, `${'minimum' in rule ? `${rule.minimum} to ${rule.maximum} pixels. ` : 'true | false. '}${rule.about}`]))}`,
  windows: () => `## Windows (theme.json "windows")
{ "settings.security": { "title": "Private Access", "width": 420, "height": 460, "fixed": true, "bars": ["menubar"] } }
By page, by category, or "app" for the window of one app, whose title may hold {app.title}. The title of a page or category is its name everywhere: under icons, in lists, in search and in the address. "progress" is the window of an operation: only width and height. "bars" says which of ${windowBars.join(', ')} stay.`,
  parts: () => `## Parts (theme.css: [part="name"][state])
${table(
  Object.keys(parts).map((name) => {
    const info = partInfo(name);
    const states = info?.states?.map((state) => `[${state}]`).join(' ');
    return [name, `${info?.about ?? ''}${states ? ` States: ${states}.` : ''}${info?.essential ? ' Cannot be hidden.' : ''}`];
  }),
)}
A theme does not have to look like a desktop. Place, order and form are free; the names say what something is and does.
@media sizes are those of the window for everything inside a window, and those of the screen for the rest.
Every part also has :hover, :active, :focus-visible, :first-child, :last-child, :nth-child() and :not([state]).
A space means "inside": [part="dialog"] [part="button"]. [page="settings"] picks one page, also a category such as "settings.security", or "app" for the page
of one app: [part="page"][page="settings"]. :root[page="settings"] [part="taskbar"] is anything on the screen while that page is open, and
:root[page="settings"] { --own-name: value } gives it values of its own.
A class on a <part> of a template lands on the element of that part. A token can be set again on any part, and counts for everything inside: --surface: #ffe600.
${table([['Dark mode', ':root[dark] { --own-name: value }, and [part="..."] uses var(--own-name).']])}
At most ${limits.cssRules} rules. z-index from -1 to ${limits.zIndex}, blur up to ${limits.blur}px. Animations use transform, opacity, clip-path, background-position,
letter-spacing and font-weight and end within ${limits.animationSeconds} seconds. With transform and opacity alone one may repeat without end when a round takes 4 seconds or more.
animation-timeline: scroll() and view() tie one to scrolling. The page is what scrolls. No !important, @import, nesting, :has() or @container.
position: fixed only for topbar and taskbar, which stand outside of the page: Orbis leaves room for them at whichever edge they are.
No hover tooltips: no title="...", and no words that appear when something is pointed at. Show the words, or give the picture alt="...", which names it for
screen readers. Charts still show their values at the pointer.`,
  templates: () => `## Templates
Files in templates: ${filesOf(templateNames.filter((name) => name !== 'widget'))}. A widget has template.html.
<name> of a page is ${pages.join(', ')}, app (one app), or a category such as settings.security.
Plain elements: ${plainTags.join(', ')}. class="own-name" is styled as .own-name in the css file. They know class, and value="{cpu.percent}",
which gives the element and everything in it var(--value) from 0 to 100, for a drawing of your own that shows a live reading.
Pictures: <img src="assets/name.svg" alt="">. An svg is text, so it can be written by hand and sent like every other file: shapes, paths, text, gradients,
masks and filters, without scripts, links, pictures or animation. In theme.css it is url("assets/name.svg").
topbar.html and dock.html replace only the bar above or the menu below the pages, and nothing else changes. Orbis puts them into the parts topbar and
taskbar, so they hold only what stands inside. For new bars in the current look of Orbis use "presentation": { "base": "orbis" }.
shell.html replaces everything around the pages at once, bars and desktop, for a completely different design. With "pages": "page" one page fills
<slot name="windows"/>, and window.html is only needed for a frame around it. With "window" they are windows a person moves.
{value} shows a value. The name of a list, such as {apps}, is how many entries it shows. <repeat items="windows">...</repeat> repeats for each entry of a list, <repeat items="pinned" limit="6"> for the first six.
In a list of pages, apps, pinned or results, start.item and desktop.icon open their entry. results is empty until something is typed. Anywhere else they take action and target like a button.
<if data="battery.percent" below="20">...</if> with is, above, below or not.
<module name="settings.security" as="${moduleViews.join('|')}" size="${widgetSizes.join('|')}"/> puts a piece of a page. What a page template leaves out appears under More.
A page has more. What a person can press always does something: a control without a function is an error, one that cannot be done now is [disabled].
<tabs><tab label="Processes" category="monitor.usage">...</tab></tabs> draws tab.list, tab and tab.panel. With category the address opens that tab. <tabs side> puts
the tabs beside the panel.
<table items="processes" sort="cpu" order="down" selects><column field="title" label="Name" icon="{icon}"/></table> draws table, table.head, table.sort, row
and table.cell. A click on a head sorts. action="open-app" is what a double click or Enter does.
<repeat items="apps" selects="first|none"> lets somebody choose an entry: {selected} is there inside it.
<chosen items="apps">...</chosen> shows the chosen one with its {fields}, and buttons in it act on it. With not it shows without a choice, with always both
times. <part name="search.field" for="apps"/> and <part name="select" for="apps" by="category|sort"/> change what the list shows.
{memory.used as ${writings.join('|')}} writes a number another way, also <column as="...">.
startup.html and shutdown.html show scenes: <scene seconds="2">...</scene> <scene>...</scene>. They play in order, the last one stays until Orbis is
ready. Together at most ${limits.sceneSeconds} seconds. They cover waiting: when Orbis is ready they end within ${limits.sceneOvertime} seconds, Escape always ends them,
and an update or power action never waits for them. <if data="session.reason" is="update"> chooses between them.
shutdown.html stays while session.over holds. After suspend it needs <part name="power.wake">, which gets [busy] at the click; after off there is nothing to press.
Both may offer <part name="button" action="open-sentinel">, no other action. <part name="progress"/> without a value is [busy] until Orbis goes on.
After suspend, session.waking is there from the click until Orbis is back or that failed: say that it wakes up, and keep power.wake.
question.html is how Orbis asks. Text and consequence are values, the answers come from <slot name="answers"/>.
Orbis also uses it to say something in place of everything else: a missing or broken page, a restore, a reset, recovery. The browser keeps it together
with the first scene of startup.html, so both work before the theme is loaded and while no server answers.
login.html is also the page that makes the first account. <if data="login.first"> chooses the words for it.
power.html is the box behind action="power": <repeat items="choices"><part name="power.choice">{title}</part></repeat> with one press for each, or
<slot name="choice"/> with action="confirm-choice". It needs a button with action="cancel".
progress.html is the window Orbis opens when somebody installs, updates, removes, backs up or restores an app here. It has the frame of window.html and minimises to
the taskbar. {task.step} and <part name="progress" value="{task.percent}"/> say how it goes on, <if data="task.busy" not> how it ended. A bar whose percent is not known runs without one while {task.busy}, {app.busy} or the {busy} of its row. It needs a button with
action="cancel-task" and one with action="close-window" for the end. The title bar has no close button. In it open-app, app-logs, app-backups and
task-details need no target. Without the file Orbis fills the window itself. Lists of apps have {busy}, {step} and {percent} for the same operation.
action="restart" and action="turn-off" follow the choice of the operator between Orbis and the server; {power.title} and {power.text} say which.
<part name="..."> places a control that Orbis operates:
${table(
  Object.keys(parts).flatMap((name) => {
    const template = partInfo(name)?.template;
    if (!template) return [];
    const where = template.in.length === templateNames.length ? 'every template' : filesOf(template.in);
    return [
      [
        name,
        `${where}${template.within ? `, inside <repeat items="${template.within}">` : ''}${template.attributes ? `, with ${template.attributes.join(', ')}` : ''}${partInfo(name)?.kinds ? `, kind="${partInfo(name)?.kinds?.join('|')}"` : ''}`,
      ],
    ];
  }),
)}`,
  slots: () => `## Slots
${table(Object.entries(slots).map(([name, { about, required, in: where }]) => [name, `${filesOf(where)}. ${about}${required ? ' Required.' : ''}`]))}`,
  actions: () => `## Actions (<part name="button" action="..." target="...">)
${table(Object.entries(actions).map(([name, { about, target }]) => [name, `${about}${target ? ` target: ${target}.` : ''}`]))}`,
  values: () => `## Values
${table(
  Object.keys(data).map((name) => {
    const info = valueInfo(name);
    const where = info?.in && filesOf(info.in).length < 120 ? ` Only in ${filesOf(info.in)}.` : '';
    return [name, `${info?.type}. ${info?.about}${info?.values ? ` One of ${info.values.join(', ')}.` : ''}${where}`];
  }),
)}`,
  lists: () => `## Lists
${table(
  Object.entries(lists).map(([name, { about, fields }]) => [
    name,
    `${about} Fields: ${Object.keys(fields)
      .map((field) => `{${field}}`)
      .join(' ')}.`,
  ]),
)}`,
  store: () => `## Store page (theme.json or widget.json, all optional)
{
  "author": { "name": "Your name", "url": "https://example.com" },
  "licence": "CC0-1.0",
  "description": "One or two sentences.",
  "website": "https://example.com",
  "repository": "https://example.com/blue-hills",
  "icon": "assets/icon.png",
  "category": "Calm",
  "keywords": ["blue", "landscape"],
  "screenshots": ["assets/desktop.webp", { "file": "assets/phone.webp", "on": "phone", "mode": "dark" }],
  "changes": [{ "version": "1.0.0", "date": "2026-12-25", "notes": "First version." }]
}
In widget.json "icon" is a name such as "disk", not a picture. Icons are listed under "Blocks of a widget".
README.md is the long description. Orbis counts screens, sounds, icons and colour schemes itself.`,
  widgets: () => widgetReference(),
  modules: () => `## Modules
${table(Object.entries(modules).map(([name, { about }]) => [name as ModuleName, about]))}`,
  sounds: () => `## Sounds (theme.json "sounds", mp3, ogg or wav)
${table(Object.entries(sounds))}`,
  icons: () => `## Icons (theme.json "icons", svg, png or webp, or { "small": "...", "large": "..." })
${iconNames.join(', ')}`,
} as const;

/** Everything a person or an AI needs to write a theme or a widget. */
export const referenceText = () =>
  `${Object.values(sections)
    .map((section) => section())
    .join('\n\n')}\n`;
