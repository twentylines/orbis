import type { AnswerKind } from '@runtipi/common/schemas/theme/answer-kinds';
import type { AnswerView } from '@runtipi/common/schemas/theme/answer-view';
import type { WidgetRow, WidgetValue } from '@runtipi/common/schemas/widgets';

const lengths = ['Longer name', 'Name here', 'Some name', 'Longer name', 'Name here', 'Some name'];
const rows = (count: number, row: WidgetRow): WidgetRow[] => lengths.slice(0, count).map((title, index) => ({ title: `${title} ${index}`, ...row }));

/** Words of a usual length. They are never seen or read out, they only give the empty view the room of a full one. */
const usual: Record<AnswerKind, { values?: Record<string, WidgetValue>; rows: WidgetRow[]; types?: Record<string, 'percent'> }> = {
  storage: { values: { used: 0, total: 512 * 1024 ** 3, free: 100 * 1024 ** 3 }, rows: rows(5, { used: 0 }) },
  bars: { rows: rows(5, { icon: 'chart', value: 0, share: 0 }), types: { value: 'percent' } },
  apps: { values: { running: 10 }, rows: rows(2, { icon: 'apps', level: 'success', state: 'Running', line: 'A short line', action: 'start' }) },
  addresses: {
    values: { name: 'Orbis' },
    rows: rows(3, { icon: 'network', url: 'https://an.address.example' }).map((row, at) => ({ ...row, url: `${row.url}${at}` })),
  },
  backups: { values: { level: 'success', kept: 10, next: 1 }, rows: [] },
  changes: { rows: rows(3, { before: 'Before', after: 'After' }) },
  facts: { rows: rows(6, { value: 'Value', icon: 'chart' }) },
  server: {
    values: { name: 'Server', state: 'Online', model: 'Model of it', cpu: 0, memory: 0, disk: 0 },
    rows: rows(6, { value: 'Some value', icon: 'chart' }),
  },
};
export function pendingData(kind: AnswerKind, only?: WidgetValue): AnswerView {
  const {
    values = {},
    rows: given,
    types = {},
  } = only ? { values: { running: 6, only }, rows: rows(6, { icon: 'apps', level: 'success' }) } : usual[kind];
  return {
    kind,
    nodes: [],
    data: [],
    types: { values: {}, lists: { 'own.rows': types } },
    values: Object.fromEntries(Object.entries(values).map(([name, value]) => [`own.${name}`, value])),
    lists: { 'own.rows': given },
  };
}
