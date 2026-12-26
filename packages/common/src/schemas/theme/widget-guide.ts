import { lists as knownLists, shellLists, valueInfo, widgetIcons, widgetTints } from './registry.js';
import { markedEntries } from './template.js';
import { formulaHelp } from './view-inputs.js';
import { widgetExamples } from './widget-examples.js';
import { attentionLevels } from './widget-names.js';
import { sourceLimits, sourcePicks, sourceTypes } from './widget-source.js';
import { sourceInfo, widgetSources, type WidgetSourceName } from '../widgets.js';

const example = widgetExamples['disk-space'];
const files = (rest = '') => `widget.json
${example['widget.json']}
template.html
${example['template.html']}
"data" names every value and list that template.html uses${rest}. "sizes" are the places it fits: bar is one line in a bar,
small, medium and large are tiles. In one template <if data="widget.size" is="bar"> tells them apart.`;

const address = `"source" reads one address besides:
{
  "address": "https://api.example.com/v1/rate",
  "every": 3600,
  "secret": { "label": "API key", "header": "Authorization", "before": "Bearer " },
  "values": { "price": { "type": "number", "from": "data.price" } },
  "lists": { "items": { "from": "data.items", "limit": 10, "fields": { "title": { "type": "text", "from": "name" }, "cost": { "type": "number", "from": "cents", "times": 0.01 } } } },
  "picks": { "cheapest": { "list": "items", "field": "title", "pick": "lowest", "by": "cost" } }
}
The template uses {own.price}, {own.cheapest} and <repeat items="own.items">{title}</repeat>. "from" names the steps to a value with dots, also "data.0.price".
"picks" takes one field of one entry of a list: ${sourcePicks.join(', ')}. "times" is what a number is multiplied with. For an app on this server write "app": "jellyfin" and "path": "/api/status"
instead of "address". The answer has to be JSON of at most ${sourceLimits.bytes / 1024} KB. "every" is ${sourceLimits.fastest} to ${sourceLimits.slowest} seconds, and nothing is asked while nobody looks.
Types: ${sourceTypes.join(', ')}. Only what is named and used reaches the widget, and every account that shows the widget can see it.
Never write a key into the files or the address. "secret" says where it belongs: "header", or "query" for a value in the address such as "api_key". Use "header" when the service takes both, because addresses end up in logs.
The person has to approve the address, and enters the secret in Orbis.`;

const attention = `"attention" says when the widget needs somebody, also while it is folded away in a bar. The first entry that holds decides:
[
  { "level": "critical", "items": "disks", "data": "percent", "above": 97, "text": "{title} is {percent} full" },
  { "level": "warn", "data": "storage.percent", "above": 90, "text": "The disk is {storage.percent} full" }
]
Levels: ${attentionLevels.join(', ')}. The condition is that of <if>: is, above, below or not. With "items" it looks at every entry of a list.
"text" is read aloud, so it says what is wrong without a colour. A value that is old or not known never raises attention.`;

const blocks = `A widget says what it shows, the active theme draws it. Every tile has one large block: value, gauge, chart, icons or clock. Words alone are refused.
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
<part name="fact" label="Today">{today}</part>   the label at the left edge, its value at the right one. Several below each other line up like a table.
<part name="button" kind="round" icon="next" label="Open updates" action="open-page" target="updates"/>
Icons: ${widgetIcons.join(', ')}, or the {icon} of an app or provider, or the logo of one app by its id: icon="app:jellyfin:runtipi". Tints: ${widgetTints.join(', ')}.
A list by its name is how many entries it has: <if data="updates" above="0">.
<if data="theme" is="its-id"> may choose another kind of a block, another order or a shorter text for one theme. It cannot show anything the rest does not.`;

/** Everything about widgets, as a part of the whole reference. */
export const widgetReference = () => `## A widget
${files(`, except the lists ${shellLists.join(', ')}`)}

${address}

${attention}

## Blocks of a widget
${blocks}`;

const text = `- One line says one thing. Never join two facts with a comma, "and" or brackets.
- Values with a name each are facts below each other: "New week in" with "3 d" at the other edge, not "71% left this week, full again in 3 d".
- Room in a small tile or one of two columns: about 24 letters for a line, 22 for a fact with its value.
- Entries of a list have one shape: name first, the same line below it, the value at the other edge with kind="apart".
- Start with a capital letter. No full stop after a few words, no words in capitals, no colon after a label.
- Round what nobody reads exactly: 1.2 kW. The types bytes, duration, percent and date write numbers and keep their unit beside them.`;

const whole = (id: keyof typeof widgetExamples) => `## ${id}
widget.json
${widgetExamples[id]['widget.json']}
template.html
${widgetExamples[id]['template.html']}`;

const describe = (name: string) => {
  const info = valueInfo(name);
  if (info) return `{${name}} ${info.type}: ${info.about}`;
  const list = Object.hasOwn(knownLists, name) ? knownLists[name as keyof typeof knownLists] : undefined;
  return list
    ? `${name}, a list: ${list.about} Fields: ${Object.entries(list.fields)
        .map(([field, type]) => `{${field}} ${type}`)
        .join(', ')}`
    : name;
};
const sources = Object.keys(widgetSources) as WidgetSourceName[];

const start = `# How to write a widget for Orbis

A widget is two short files that say what it shows. The active theme draws it, so the same files look right in every theme.
Use blocks only. No scripts, no pictures from the web, and no widget.css unless the person asks for something no block can show.

1. Data: a name from the list below, or one address on the web or of an app on this server (topic "address").
2. Write widget.json and template.html.
3. check_widget, and correct until "ok" is true. It says what each size shows in every installed theme, what does not fit and where.
4. save_widget_draft. Then ask the person to look at it. Only a person can approve a widget, and nothing is fetched before that.

A good widget answers one question at a glance:
- small: a header, one large block and at most one line below it. Together they fill the tile without crowding it.
- medium: the same beside or above a chart. large: a chart or a list of up to six entries, and a line of facts at the bottom.
- bar: one line of a few words, for example <span>Power {own.price} ct</span>.
- Colours say something. Choose a tone from the number (warning="above 80") and leave the rest to the theme.
- Say everything once. The header already names the widget, and Orbis writes units itself.
- An empty list and a value nobody knows are normal. Say what is good about it: <if data="updates" above="0" not>Everything is up to date</if>.

## Text
${text}

## The files
${files()}

## Blocks
${blocks}

## Data of this server, for "data" in widget.json (types and fields: topic "data")
${sources.map((name) => `- ${sourceInfo(name).label}${sourceInfo(name).operator ? ' (only operators see it)' : ''}: ${sourceInfo(name).names.join(', ')}`).join('\n')}
`;

const comparison = {
  title: 'Space by app',
  icon: 'disk',
  data: {
    total: 5000000000,
    apps: [
      { title: 'Photos', used: 3000000000 },
      { title: 'Music', used: 2000000000 },
    ],
  },
  types: { total: 'bytes', 'apps.used': 'bytes' },
  template: `<part name="value" value="{own.total}" detail="of {storage.total} on this server"/>
<ul><repeat items="own.apps"><li><part name="group" kind="apart">
<part name="name">{title}</part><part name="value" value="{used}"/>
<part name="button" action="reply" target="Show me the files in {title}">Inspect</part>
</part></li></repeat></ul>`,
};

const answer = `Use show_view for a comparison, a trend, a choice, a small overview or something to set in the current answer.
Write plain text for one number or a short explanation.
Text in a view:
${text}
Send a title and template. The active theme draws the blocks from topic "start".
Skip widget files, CSS, scripts and remote images. The title is already shown.
Put your own values in data and use {own.name} in the template.
Numbers, text, flags and series of numbers get their types automatically.
For units or dates give types by field, e.g. {"size":"bytes","apps.load":"percent"}.
Types include ${sourceTypes.join(', ')}.
A series fits <part name="chart" kind="line" value="{own.history}"/>.
For a list of objects use <ul><repeat items="own.x"><li><part name="group" kind="apart">…</part></li></repeat></ul>.
Inside repeat use row fields directly, e.g. {title}.
Rank a list by its largest value and put <part name="gauge" kind="bar" value="{share}" label="{title}"/> below each name, with share as percent.
What a tool left out or could not explain is a row of its own, never part of a sentence. Numbers come only from tool results.
After disk_use send title, storage (the measured mount) and the same server. Use "local" for this server. Orbis draws total, used, folders and what is not accounted for.
Live values like {cpu.percent} need no declaration. See topic "data" for names.
<part name="button" action="reply" target="Words the person says with it">Choose</part> sends a reply when pressed.
To let the person set values, describe them in "inputs" and place each once with <input name="people"/>, e.g.
{"people":{"kind":"slider","label":"People","min":1,"max":12,"value":4,"unit":"guests"},"size":{"kind":"choice","label":"Size","options":["Small","Large"]}}
Kinds: slider and number (min, max, step, unit), switch, choice, text (length, placeholder), date and time (min, max). "optional":true may stay empty.
For options you can name a list of data: its titles are offered, and {own.size.price} is a field of the chosen entry.
{own.people} and everything made from it follows at once, also in <if>. "computed" works it out, each from those above it, e.g.
{"total":"people * 12 + drinks * 5","years.saved":"year * monthly","apps":"used >= least and (kind = type or type = 'All')"}
That is a value, a field of every entry of a list, and which entries of a list stay. ${formulaHelp}
<part name="button" action="send">Plan it</part> sends what was set as the next message. One per view, without reply buttons.
Passwords, keys and codes only with ask_person.
Use the returned id to replace a view in this answer. Correct any reported errors before retrying.
Example arguments for show_view
{
${Object.entries(comparison)
  .map(([key, value]) => `  "${key}": ${JSON.stringify(value)}`)
  .join(',\n')}
}`;

export const guideTopics = {
  start: 'The files, all blocks, and what makes a good widget',
  data: 'Every value and list of this server, with types and fields',
  address: 'Reading from the web or from an app, with a secret',
  attention: 'Saying that something needs a person',
  examples: 'Three complete widgets',
  answer: 'Draw a small view in an assistant answer with show_view',
} as const;
export type GuideTopic = keyof typeof guideTopics;
export const isGuideTopic = (topic: string): topic is GuideTopic => Object.hasOwn(guideTopics, topic);

/** What an AI reads before it writes a widget, one topic at a time. */
export function widgetGuide(topic: GuideTopic): string {
  switch (topic) {
    case 'answer':
      return answer;
    case 'data':
      return `# Data of this server
${sources.map((name) => `## ${sourceInfo(name).label}, read every ${sourceInfo(name).every} seconds${sourceInfo(name).operator ? '. Only operators see it' : ''}\n${sourceInfo(name).names.map(describe).join('\n')}`).join('\n\n')}

A value that is not known shows as a dash, never as 0. {level} is success, warning or error and fits tone="{level}".`;
    case 'address':
      return `# Reading from an address\n${address}`;
    case 'attention':
      return `# When it needs a person\n${attention}`;
    case 'examples':
      return `# Complete widgets\n${(Object.keys(widgetExamples) as (keyof typeof widgetExamples)[]).map(whole).join('\n')}`;
    default:
      return start;
  }
}
