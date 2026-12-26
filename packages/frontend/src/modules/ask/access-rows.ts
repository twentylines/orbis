import type { AssistantApproval } from '@runtipi/common/schemas/assistant';

type Row = { text: string; names: string[]; warning: boolean };

function portName(raw: string) {
  const match = /^(?:(.+):)?(\d+)(?: → |:)(\d+)(?:\/(?:tcp|udp|tcp\+udp))?$/i.exec(raw);
  if (!match) return /^\d+$/.test(raw) ? `Port ${raw}` : raw;
  const [, address, port, target] = match;
  const where = address && address !== 'All interfaces' ? ` on ${address}` : '';
  const service = target === '53' ? ', for DNS' : target === '80' ? ', for web traffic' : target === '443' ? ', for HTTPS' : '';
  return `Port ${port}${where}${service}`;
}

export function accessRows(access: AssistantApproval['access']) {
  const rows = new Map<string, Row>();
  const add = (text: string, raw?: string, warning = false) => {
    const row = rows.get(text) ?? { text, names: [], warning };
    if (raw && raw !== text && !row.names.includes(raw)) row.names.push(raw);
    row.warning ||= warning;
    rows.set(text, row);
  };
  if (access.privileged) add('Privileged container', undefined, true);
  for (const raw of access.network) {
    if (raw === 'host') add('Host network', undefined, true);
    else add(portName(raw), raw);
  }
  for (const raw of access.folders) {
    const source = raw.split(/:| → /)[0] ?? '';
    const readOnly = /(?:^|[:,])ro(?:,|$)|\(read only\)$/.test(raw);
    const mode = readOnly ? ', read only' : '';
    if (/docker\.sock/i.test(raw)) add(`Docker socket (${raw})`, undefined, true);
    else if (/^\$\{APP_DATA_DIR\}(?:\/[\w. -]+)*\/?$/.test(source) && !source.split('/').includes('..')) add(`Its own app folder${mode}`, raw);
    else add(raw, undefined, true);
  }
  for (const address of access.addresses) add(address);
  return [...rows.values()].sort((a, b) => Number(b.warning) - Number(a.warning));
}
