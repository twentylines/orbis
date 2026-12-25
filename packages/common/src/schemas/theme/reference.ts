import {
  actions,
  contractVersion,
  engineVersion,
  data,
  iconNames,
  limits,
  lists,
  modules,
  partInfo,
  parts,
  presentation,
  shellValues,
  shellLists,
  slots,
  sounds,
  templateNames,
  tokens,
  valueInfo,
  widgetIcons,
  widgetSizes,
  widgetTints,
  type ModuleName,
} from './registry.js';
import { markedEntries, moduleViews, plainTags } from './template.js';
import { attentionLevels } from './widget-names.js';
import { sourceLimits, sourceTypes } from './widget-source.js';

const table = (rows: (readonly string[])[]) => rows.map((row) => `- ${row.filter(Boolean).join(': ')}`).join('\n');

/** Everything a person or an AI needs to write a theme or a widget, made from the registry so that it is never out of date. */
export function referenceText() {
  return `# Daymoon Engine — Orbis themes and widgets, version ${engineVersion}

A theme is a folder. Only theme.json is required, with api, id, name and version. Orbis finds the rest by name:
theme.css, templates/<name>.html and files in assets. A widget is a folder with widget.json, template.html, and widget.css if it needs one.
No scripts, no addresses outside the folder.
"api" is the Daymoon Engine the folder was made for: ${contractVersion}, or a version such as "1.2" in quotes when it uses names added in 1.2. Orbis with a
newer engine still shows it, and says what looks different. Orbis with an older one asks for an update first.

## Smallest theme

theme.json
{
  "api": ${contractVersion},
  "id": "blue-hills",
  "name": "Blue hills",
  "version": "1.0.0",
  "tokens": { "accent": "#245edb", "radius": 3 }
}

theme.css
[part="window.title"][active] { background: linear-gradient(#0a5be0, #0a45b8); color: #fff }

## Tokens (theme.json "tokens", and "dark" for dark mode; in theme.css as var(--accent))
${table(Object.entries(tokens).map(([name, { type, about }]) => [name, `${type}. ${about}`]))}

More for theme.css, set by Orbis: ${Object.entries(shellValues)
    .map(([name, about]) => `var(--${name}) ${about}`)
    .join(' ')}

## Colour schemes (theme.json "schemes")
[{ "id": "sage", "name": "Sage", "tokens": { "accent": "#75854a" }, "dark": {}, "wallpaper": "assets/sage.webp" }]
Each changes only what it names. In theme.css: :root[scheme="sage"] { --own-name: value }. "wallpaper" also exists for the whole theme.

## Choices (theme.json "presentation", with "phone" and "tablet" for what differs there)
${table(Object.entries(presentation).map(([name, { about, values }]) => [name, `${values.join(' | ')}. ${about}`]))}
categories also takes one value per page: { "settings": "windows", "home": "icons" }.

## Parts (theme.css: [part="name"][state])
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
A space means "inside": [part="dialog"] [part="button"]. [page="settings"] picks one page: [part="page"][page="settings"].
${table([['Dark mode', ':root[dark] { --own-name: value }, and [part="..."] uses var(--own-name).']])}
At most ${limits.cssRules} rules. z-index from -1 to ${limits.zIndex}, blur up to ${limits.blur}px. Animations use transform and opacity and end within ${limits.animationSeconds} seconds;
only progress, startup and power.wake may repeat without end. No !important, @import, nesting or position: fixed.
No hover tooltips: no title="...", and no words that appear when something is pointed at. Show the words, or give the picture alt="...", which names it for
screen readers. Charts still show their values at the pointer.

## Templates
Files: ${templateNames
    .filter((name) => name !== 'widget')
    .map((name) => `templates/${name}.html`)
    .join(', ')}. A widget has template.html.
Plain elements: ${plainTags.join(', ')}. class="own-name" is styled as .own-name in the css file.
{value} shows a value. <repeat items="windows">...</repeat> repeats for each entry of a list, <repeat items="pinned" limit="6"> for the first six.
In a list of pages, apps, pinned or results, start.item and desktop.icon open their entry. Anywhere else they take action and target like a button.
<if data="battery.percent" below="20">...</if> with is, above, below or not.
<module name="settings.security" as="${moduleViews.join('|')}" size="${widgetSizes.join('|')}"/> puts a piece of a page. What a page template leaves out appears under More.
startup.html and shutdown.html show scenes: <scene seconds="2">...</scene> <scene>...</scene>. They play in order, the last one stays until Orbis is
ready. Together at most ${limits.sceneSeconds} seconds. They cover waiting: when Orbis is ready they end within ${limits.sceneOvertime} seconds, a person can always skip them,
and an update or power action never waits for them. <if data="session.reason" is="update"> chooses between them.
shutdown.html stays while session.over holds. After suspend it needs <part name="power.wake">, which gets [busy] at the click; after off there is nothing to press.
Both may offer <part name="button" action="open-sentinel">, no other action. <part name="progress"/> without a value is [busy] until Orbis goes on.
question.html is how Orbis asks. Text and consequence are values, the answers come from <slot name="answers"/>.
<part name="..."> places a control that Orbis operates:
${table(
  Object.keys(parts).flatMap((name) => {
    const template = partInfo(name)?.template;
    if (!template) return [];
    const where = template.in.length === templateNames.length ? 'every template' : template.in.map((entry) => `${entry}.html`).join(', ');
    return [
      [
        name,
        `${where}${template.within ? `, inside <repeat items="${template.within}">` : ''}${template.attributes ? `, with ${template.attributes.join(' and ')}` : ''}`,
      ],
    ];
  }),
)}

## Slots
${table(Object.entries(slots).map(([name, { about, required, in: where }]) => [name, `${where.map((entry) => `${entry}.html`).join(', ')}. ${about}${required ? ' Required.' : ''}`]))}

## Actions (<part name="button" action="..." target="...">)
${table(Object.entries(actions).map(([name, { about, target }]) => [name, `${about}${target ? ` target: ${target}.` : ''}`]))}

## Values
${table(
  Object.keys(data).map((name) => {
    const info = valueInfo(name);
    const where = info?.in && info.in.length < 6 ? ` Only in ${info.in.map((entry) => `${entry}.html`).join(', ')}.` : '';
    return [name, `${info?.type}. ${info?.about}${info?.values ? ` One of ${info.values.join(', ')}.` : ''}${where}`];
  }),
)}

## Lists
${table(
  Object.entries(lists).map(([name, { about, fields }]) => [
    name,
    `${about} Fields: ${Object.keys(fields)
      .map((field) => `{${field}}`)
      .join(' ')}.`,
  ]),
)}

## Store page (theme.json or widget.json, all optional)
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
README.md is the long description. Orbis counts screens, sounds, icons and colour schemes itself.

## A widget
widget.json
{
  "api": ${contractVersion},
  "id": "disk-space",
  "name": "Disk space",
  "version": "1.0.0",
  "icon": "disk",
  "sizes": ["bar", "small"],
  "data": ["storage.percent", "storage.free", "storage.total"]
}
template.html
<if data="widget.size" is="bar">Disk {storage.percent}</if>
<if data="widget.size" is="small">
  <part name="widget.header" icon="disk">Disk</part>
  <part name="gauge" kind="fill" value="{storage.percent}" label="Used" warning="above 85" error="above 95"/>
  <part name="widget.foot"><part name="value" value="{storage.free}" detail="free of {storage.total}"/></part>
</if>

"data" names every value and list above that template.html uses, except the lists ${shellLists.join(', ')}. "sizes" are the places it fits: bar is one line in a bar,
small, medium and large are tiles. In one template <if data="widget.size" is="bar"> tells them apart. "source" reads one address besides:
{
  "address": "https://api.example.com/v1/rate",
  "every": 3600,
  "secret": { "label": "API key", "header": "Authorization", "before": "Bearer " },
  "values": { "price": { "type": "number", "from": "data.price" } },
  "lists": { "items": { "from": "data.items", "limit": 10, "fields": { "title": { "type": "text", "from": "name" } } } }
}
The template uses {own.price} and <repeat items="own.items">{title}</repeat>. For an app on this server write "app": "jellyfin" and "path": "/api/status"
instead of "address". The answer has to be JSON of at most ${sourceLimits.bytes / 1024} KB. "every" is ${sourceLimits.fastest} to ${sourceLimits.slowest} seconds, and nothing is asked while nobody looks.
Types: ${sourceTypes.join(', ')}. Only what is named and used reaches the widget, and every account that shows the widget can see it.
Never write a key into the files or the address. "secret" says where it belongs: "header", or "query" for a value in the address such as "api_key". Use "header" when the service takes both, because addresses end up in logs.
The person has to approve the address, and enters the secret in Orbis.
"attention" says when the widget needs somebody, also while it is folded away in a bar. The first entry that holds decides:
[
  { "level": "critical", "items": "disks", "data": "percent", "above": 97, "text": "{title} is {percent} full" },
  { "level": "warn", "data": "storage.percent", "above": 90, "text": "The disk is {storage.percent} full" }
]
Levels: ${attentionLevels.join(', ')}. The condition is that of <if>: is, above, below or not. With "items" it looks at every entry of a list.
"text" is read aloud, so it says what is wrong without a colour. A value that is old or not known never raises attention.

## Blocks of a widget
A widget says what it shows, the active theme draws it. Every tile has one large block: value, gauge, chart, icons or clock. Words alone are refused.
<part name="widget.header" icon="power" detail="Cheapest at {own.best}">Power price</part>   first, "detail" stands at the other edge
<part name="value" value="{own.price}" unit="ct" detail="per kWh"/>   splits "1.4 TB" by itself
<part name="gauge" kind="ring | arc | bar | fill" value="{cpu.percent}" icon="{icon}" label="Session"/>   a number that is no percentage needs full="5000" or
full="{memory.total}". A gauge inside a ring is a second ring. "fill" fills the whole tile. value and other blocks can stand inside an arc.
<part name="chart" kind="line | bars" value="{cpu.history}"/>   or out of a list: items="own.hours" value="{price}" label="{at}" marked="now". marked is ${markedEntries.join(', ')} or a
yes or no value. first, middle and last write labels below it.
<part name="icons" kind="row | grid | stack"><repeat items="apps" limit="10"><part name="icon" icon="{icon}" label="{title}" tone="{level}"/></repeat></part>
<part name="status" tone="success">Good time</part>   tone is success, warning, error or a {value} of the type level
success="below 13" warning="above 20" error="above 30" on value, gauge and chart choose the tone from the number.
<part name="group"> puts blocks beside each other, kind="apart" the last one at the other edge. <part name="columns"> holds <part name="column">.
<part name="name"> is what it is about, <part name="line"> smaller text, <part name="widget.foot"> stands at the bottom.
<part name="button" kind="round" icon="next" label="Open updates" action="open-page" target="updates"/>
Icons: ${widgetIcons.join(', ')}, or the {icon} of an app or provider. Tints: ${widgetTints.join(', ')}.
A list by its name is how many entries it has: <if data="updates" above="0">.
<if data="theme" is="orbis-xp"> may choose another kind of a block, another order or a shorter text for one theme. It cannot show anything the rest does not.

## Modules
${table(Object.entries(modules).map(([name, { about }]) => [name as ModuleName, about]))}

## Sounds (theme.json "sounds", mp3, ogg or wav)
${table(Object.entries(sounds))}

## Icons (theme.json "icons", png or webp, or { "small": "...", "large": "..." })
${iconNames.join(', ')}
`;
}
