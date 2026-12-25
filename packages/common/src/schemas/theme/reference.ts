import {
  actions,
  contractVersion,
  data,
  iconNames,
  limits,
  lists,
  modules,
  partInfo,
  parts,
  presentation,
  slots,
  sounds,
  templateNames,
  tokens,
  widgetSizes,
  type ModuleName,
} from './registry.js';
import { moduleViews, plainTags } from './template.js';

const table = (rows: (readonly string[])[]) => rows.map((row) => `- ${row.filter(Boolean).join(': ')}`).join('\n');

/** Everything a person or an AI needs to write a theme or a widget, made from the registry so that it is never out of date. */
export function referenceText() {
  return `# Orbis themes and widgets, api ${contractVersion}

A theme is a folder. Only theme.json is required, with api, id, name and version. Orbis finds the rest by name:
theme.css, templates/<name>.html and files in assets. A widget is a folder with widget.json, template.html, and widget.css if it needs one.
No scripts, no addresses outside the folder.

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
Every part also has :hover, :active, :focus-visible, :first-child, :last-child, :nth-child() and :not([state]).
A space means "inside": [part="dialog"] [part="button"]. [page="settings"] picks one page: [part="page"][page="settings"].
${table([['Dark mode', ':root[dark] { --own-name: value }, and [part="..."] uses var(--own-name).']])}
At most ${limits.cssRules} rules. z-index from -1 to ${limits.zIndex}, blur up to ${limits.blur}px. Animations use transform and opacity and end within ${limits.animationSeconds} seconds;
only progress and startup may repeat without end. No !important, @import, nesting or position: fixed.

## Templates
Files: ${templateNames
    .filter((name) => name !== 'widget')
    .map((name) => `templates/${name}.html`)
    .join(', ')}. A widget has template.html.
Plain elements: ${plainTags.join(', ')}. class="own-name" is styled as .own-name in the css file.
{value} shows a value. <repeat items="windows">...</repeat> repeats for each entry of a list.
<if data="battery.percent" below="20">...</if> with is, above, below or not.
<module name="settings.security" as="${moduleViews.join('|')}" size="${widgetSizes.join('|')}"/> puts a piece of a page. What a page template leaves out appears under More.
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
${table(Object.entries(data).map(([name, { type, about }]) => [name, `${type}. ${about}`]))}

## Lists
${table(
  Object.entries(lists).map(([name, { about, fields }]) => [
    name,
    `${about} Fields: ${Object.keys(fields)
      .map((field) => `{${field}}`)
      .join(' ')}.`,
  ]),
)}

## Modules
${table(Object.entries(modules).map(([name, { about }]) => [name as ModuleName, about]))}

## Sounds (theme.json "sounds", mp3, ogg or wav)
${table(Object.entries(sounds))}

## Icons (theme.json "icons", png or webp)
${iconNames.join(', ')}
`;
}
