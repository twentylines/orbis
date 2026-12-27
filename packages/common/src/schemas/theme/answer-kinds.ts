import type { AnswerViewSource } from './answer-view.js';

/** What an answer about this server can show. Orbis draws each kind itself, and a theme paints its template. */
export const answerKinds = ['storage', 'bars', 'apps', 'addresses', 'backups', 'changes', 'facts', 'server'] as const;
export type AnswerKind = (typeof answerKinds)[number];

export type AnswerLevel = 'success' | 'warning' | 'error';
type Plain = Record<string, string | number | boolean | number[] | null | undefined>;
export type BarRow = { title: string; icon?: string; value: number; share: number };
export type AppRow = { title: string; icon: string; level: AnswerLevel; state: string; line?: string; action?: 'start' | 'logs' | '' };
export type AddressRow = { title: string; icon: string; url: string; line?: string };
export type MomentRow = { at: number; level: AnswerLevel };
export type ChangeRow = { title: string; icon?: string; before: string; after: string };
export type FactRow = { title: string; icon?: string; value: string; unit?: string; line?: string; share?: number; level?: AnswerLevel };
export type SpecRow = { title: string; icon?: string; value: string };
export type AnswerData = {
  bars: { detail?: string; rows: BarRow[] };
  /** `only` leaves out every app that is not running, and `place` is the paired server it is about. */
  apps: { running: number; only?: 'running'; place?: string; rows: AppRow[] };
  addresses: { name: string; app?: string; rows: AddressRow[] };
  backups: {
    last?: number;
    next?: number;
    level: AnswerLevel;
    line?: string;
    used?: number;
    free?: number;
    incomplete?: number;
    kept: number;
    moments: MomentRow[];
  };
  changes: { button?: string; reply?: string; action?: 'update'; rows: ChangeRow[] };
  facts: { rows: FactRow[] };
  /** This server or a paired one. `latency` is in milliseconds, and `url` opens it. */
  server: {
    name: string;
    model?: string;
    level: AnswerLevel;
    state: string;
    address?: string;
    latency?: number;
    url?: string;
    cpu?: number;
    memory?: number;
    disk?: number;
    rows: SpecRow[];
  };
};

const list = (rows: string) => `<ul><repeat items="own.rows"><li>${rows}</li></repeat></ul>`;
const apart = (...inside: string[]) => `<part name="group" kind="apart">${inside.join('')}</part>`;
const name = '<part name="name">{title}</part>';
const line = '<if data="line"><part name="line">{line}</part></if>';

/** Only text and numbers ever come into these blocks from outside. */
const kinds: { [Kind in keyof AnswerData]: Pick<AnswerViewSource, 'template' | 'types' | 'icon'> } = {
  bars: {
    icon: 'chart',
    template: `<if data="own.detail"><part name="line">{own.detail}</part></if>
${list(`${apart(name, '<part name="line">{value}</part>')}<part name="gauge" kind="bar" value="{share}" label="{title}"/>`)}`,
    types: { 'rows.share': 'percent' },
  },
  apps: {
    icon: 'apps',
    template: `<part name="value" value="{own.running}" detail="running"/><if data="own.place"><part name="line">{own.place}</part></if>
${list(
  `${apart(name, '<part name="status" tone="{level}">{state}</part>')}${line}
<if data="action" is="start"><part name="button" action="reply" target="Start {title}">Start</part></if>
<if data="action" is="logs"><part name="button" action="reply" target="Show me the log of {title}">Show log</part></if>`,
)}`,
    types: { 'rows.level': 'level' },
  },
  addresses: {
    icon: 'network',
    template: list(`${apart(name, '<part name="line">{url}</part>')}${line}`),
  },
  backups: {
    icon: 'backup',
    template: `<part name="group"><part name="status" tone="{own.level}">{own.line}</part></part>
<if data="own.last"><part name="fact" label="Last">{own.last}</part></if>
<if data="own.next"><part name="fact" label="Next">{own.next}</part></if>
<if data="own.used"><part name="fact" label="Size">{own.used}</part></if>
<part name="fact" label="Kept">{own.kept}</part>
<if data="own.free"><part name="fact" label="Free">{own.free}</part></if>
<if data="own.incomplete" above="0"><part name="fact" label="Incomplete days">{own.incomplete}</part></if>`,
    types: { level: 'level', last: 'date', next: 'date', used: 'bytes', free: 'bytes', 'moments.at': 'date', 'moments.level': 'level' },
  },
  changes: {
    icon: 'check',
    template: `${list(`${name}<part name="line"><if data="before">{before} → </if>{after}</part>`)}
<if data="own.action" is="update"><part name="button" action="update-all-apps">{own.button}</part></if>
<if data="own.reply"><part name="button" action="reply" target="{own.reply}">{own.button}</part></if>`,
  },
  facts: {
    icon: 'chart',
    template: list(
      `${apart(name, '<part name="line">{value} {unit}</part>')}${line}<if data="share"><part name="gauge" kind="bar" value="{share}" label="{title}" warning="above 85" error="above 95"/></if>`,
    ),
    types: { 'rows.share': 'percent', 'rows.level': 'level' },
  },
  server: {
    icon: 'server',
    template: `${apart('<part name="name">{own.name}</part>', '<part name="status" tone="{own.level}">{own.state}</part>')}
<if data="own.model"><part name="line">{own.model}</part></if>
<if data="own.address"><part name="line">{own.address}<if data="own.latency">, answers in {own.latency} ms</if></part></if>
${(['cpu', 'memory', 'disk'] as const)
  .map((part) => {
    const label = { cpu: 'Processor', memory: 'Memory', disk: 'Disk' }[part];
    return `<if data="own.${part}"><part name="fact" label="${label}">{own.${part}}</part><part name="gauge" kind="bar" value="{own.${part}}" label="${label}" warning="above 85" error="above 95"/></if>`;
  })
  .join('')}
${list(apart(name, '<part name="line">{value}</part>'))}`,
    types: { level: 'level', cpu: 'percent', memory: 'percent', disk: 'percent', 'rows.title': 'text', 'rows.value': 'text' },
  },
};

/** One known kind with its data, in the format of every other view. */
export function answerSource<Kind extends keyof AnswerData>(
  kind: Kind,
  data: AnswerData[Kind],
  types: Record<string, string> = {},
  icon?: string,
): AnswerViewSource {
  const known = kinds[kind];
  return { kind, icon: icon ?? known.icon, template: known.template, types: { ...known.types, ...types }, data: withFields(kind, data) };
}

/** A template may name a field that no entry has this time. */
const fields: { [Kind in keyof AnswerData]: { own?: Plain; rows: Plain } } = {
  bars: { own: { detail: null }, rows: {} },
  apps: { own: { only: '', place: '' }, rows: { line: '', action: '' } },
  addresses: { rows: { line: '' } },
  backups: { own: { last: null, next: null, line: '', used: null, free: null, incomplete: 0 }, rows: {} },
  changes: { own: { action: '', reply: '', button: '' }, rows: {} },
  facts: { rows: { line: '', unit: '' } },
  server: { own: { model: '', address: '', url: '', latency: null, cpu: null, memory: null, disk: null }, rows: {} },
};
const said = (values: object) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
function withFields(kind: keyof AnswerData, data: object) {
  const { own, rows } = fields[kind];
  const known = said(data) as { rows?: object[] };
  return { ...own, ...known, ...(known.rows && { rows: known.rows.map((row) => ({ ...rows, ...said(row) })) }) };
}
