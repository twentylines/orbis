import type { AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { isRecord } from '@/common/values';
import { diskStatus } from '../agent-access/disk-use';
import { ToolError } from '../agent-access/agent-input';

type Folder = { folder: string; depth: number; bytes: number };
const shownFolders = 8;
const bytesOf = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
const recordsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const sentence = (words: string) => {
  const plain = words.replaceAll('_', ' ').trim().replace(/\.$/, '');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/** Every name and block here is fixed, so an app or a folder can only ever be text in it. */
const template = (rows: number, kinds: number, reasons: number) => `<part name="widget.header" icon="disk" detail="{own.free} free"/>
<part name="value" value="{own.used}" detail="used of {own.total}"/>
<if data="own.measurement"><part name="line">{own.measurement}</part></if>
<part name="gauge" kind="bar" value="{own.full}" label="Used" warning="above 85" error="above 95"/>
<ul>
${
  rows
    ? `<repeat items="own.rows"><li>
<part name="group" kind="apart"><part name="name">{title}</part><part name="line">{used}</part></part>
<part name="gauge" kind="bar" value="{share}" label="{title}"/>
<if data="inside"><part name="line">{insideUsed} of it in {inside}</part></if>
</li></repeat>`
    : ''
}
<if data="own.missing" above="0"><li>
<part name="group" kind="apart"><part name="name">Not accounted for</part><part name="line">{own.missing}</part></part>
<part name="gauge" kind="bar" value="{own.missingShare}" label="Not accounted for" warning="above 0"/>
${reasons ? `<repeat items="own.reasons"><part name="line">{text}</part></repeat>` : ''}
</li></if>
</ul>
${kinds ? `<repeat items="own.kinds"><part name="fact" label="{title}">{used}</part></repeat>` : ''}
<if data="own.partial"><part name="status" tone="warning">Measuring stopped early</part></if>`;

export class DiskMeasurements {
  private servers = new Map<string, { name: string; mounts: Map<string, unknown> }>();

  add(value: unknown, server = { id: 'local', name: 'local' }) {
    if (!isRecord(value)) return;
    const mounts = this.servers.get(server.id)?.mounts ?? new Map<string, unknown>();
    for (const disk of recordsOf(value.disks)) {
      const reading = { disks: [disk], partial: value.partial };
      for (const mount of [disk.mount, ...(Array.isArray(disk.mounts) ? disk.mounts : [])]) if (typeof mount === 'string') mounts.set(mount, reading);
    }
    this.servers.set(server.id, { name: server.name, mounts });
  }

  get({ storage, server }: Record<string, unknown>) {
    if (typeof storage !== 'string') return;
    const selected = typeof server === 'string' ? server.trim().toLowerCase() : undefined;
    const byId = selected === 'local' || (selected && this.servers.has(selected));
    const matches = [...this.servers].filter(
      ([id, { name, mounts }]) => mounts.has(storage) && (!selected || (byId ? id : name.toLowerCase()) === selected),
    );
    if (matches.length > 1)
      throw new ToolError('Several servers measured this mount. Add server with the paired server id or "local" for this server.');
    if (!matches.length && this.servers.size) throw new ToolError('That mount was not measured on that server. Call disk_use there first.');
    return matches[0]?.[1].mounts.get(storage);
  }
}

/** Where the space of one disk went. All numbers come from the measurement, and none from the AI. */
export function storageView(measured: unknown, mount: string): AnswerViewSource {
  const disks = isRecord(measured) ? recordsOf(measured.disks) : [];
  if (!isRecord(measured) || !disks.length) throw new ToolError('Measure with disk_use first, in this answer.');
  const disk = disks.find((one) => one.mount === mount || (Array.isArray(one.mounts) && one.mounts.includes(mount)));
  const total = bytesOf(disk?.sizeBytes);
  const used = bytesOf(disk?.usedBytes);
  if (!disk || total === undefined || used === undefined)
    throw new ToolError(`That disk was not measured. Use one of ${disks.map((one) => String(one.mount)).join(', ')}.`);
  const share = (bytes: number) => (used ? Math.min(100, (bytes / used) * 100) : 0);
  const folders = recordsOf(disk.folders).flatMap((one): Folder[] => {
    const bytes = bytesOf(one.bytes);
    return typeof one.folder === 'string' && one.folder !== disk.mount && bytes ? [{ folder: one.folder, depth: Number(one.depth) || 0, bytes }] : [];
  });
  folders.sort((one, other) => other.bytes - one.bytes);
  // Folders inside others are counted there already, so only the outermost ones are ranked.
  const top = folders.filter(
    ({ folder }) => !folders.some((outer) => outer.folder !== folder && folder.startsWith(`${outer.folder.replace(/\/$/, '')}/`)),
  );
  const kinds = recordsOf(disk.categories).flatMap((one) => {
    const bytes = bytesOf(one.bytes);
    return typeof one.name === 'string' && bytes ? [{ title: sentence(one.name), used: bytes, share: share(bytes) }] : [];
  });
  kinds.sort((one, other) => other.used - one.used);
  const rest = top.slice(shownFolders);
  const restBytes = rest.reduce((sum, { bytes }) => sum + bytes, 0);
  const rows = [
    ...top.slice(0, shownFolders).map(({ folder, bytes }) => {
      const inside = folders.find((one) => one.folder.startsWith(`${folder}/`) && one.bytes >= bytes / 4);
      return { title: folder, used: bytes, share: share(bytes), inside: inside?.folder ?? '', insideUsed: inside?.bytes ?? 0 };
    }),
    ...(rest.length ? [{ title: `${rest.length} smaller folders`, used: restBytes, share: share(restBytes) }] : []),
  ];
  const accounted = bytesOf(disk.accountedBytes);
  const missing = bytesOf(disk.unaccounted) ?? (accounted === undefined ? 0 : Math.max(0, used - accounted));
  const reasons = Array.isArray(disk.reasons) ? disk.reasons.filter((one) => typeof one === 'string') : [];
  return {
    icon: 'disk',
    template: template(rows.length, kinds.length, reasons.length),
    data: {
      used,
      total,
      free: bytesOf(disk.availableBytes) ?? bytesOf(disk.freeBytes) ?? Math.max(0, total - used),
      full: total ? (used / total) * 100 : 0,
      rows,
      kinds,
      missing,
      missingShare: share(missing),
      reasons: reasons.slice(0, 4).map((text) => ({ text: sentence(text) })),
      measurement: diskStatus(disk),
      partial: disk.measuring !== true && (disk.partial === true || (disk.measuredAt === undefined && measured.partial === true)),
    },
    types: {
      used: 'bytes',
      total: 'bytes',
      free: 'bytes',
      full: 'percent',
      missing: 'bytes',
      missingShare: 'percent',
      'rows.used': 'bytes',
      'rows.share': 'percent',
      'rows.insideUsed': 'bytes',
      'kinds.used': 'bytes',
      'kinds.share': 'percent',
    },
  };
}
