import type { AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { isRecord } from '@/common/values';
import { diskStatus } from '../agent-access/disk-use';
import { ToolError } from '../agent-access/agent-input';

type Folder = { folder: string; bytes: number };
const shownFolders = 5;
const bytesOf = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
const recordsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const sentence = (words: string) => {
  const plain = words.replaceAll('_', ' ').trim().replace(/\.$/, '');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/** Every name and block here is fixed, so an app or a folder can only ever be text in it. */
const template = (rows: number, kinds: number, reasons: number, disks: number) => `<part name="widget.header" icon="disk" detail="{own.free} free"/>
<part name="value" value="{own.used}" detail="used of {own.total}"/>
<if data="own.note"><part name="line">{own.note}</part></if>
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
${disks ? `<repeat items="own.disks"><part name="fact" label="{title}">{used} of {total}</part></repeat>` : ''}`;

export class DiskMeasurements {
  private servers = new Map<string, { name: string; mounts: Map<string, unknown> }>();

  add(value: unknown, server = { id: 'local', name: 'local' }) {
    if (!isRecord(value)) return;
    const mounts = this.servers.get(server.id)?.mounts ?? new Map<string, unknown>();
    for (const disk of recordsOf(value.disks)) {
      for (const mount of [disk.mount, ...(Array.isArray(disk.mounts) ? disk.mounts : [])]) if (typeof mount === 'string') mounts.set(mount, value);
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

function rankedFolders(input: unknown, root: string, used: number) {
  const distinct = new Map<string, Folder>();
  for (const one of recordsOf(input)) {
    const bytes = bytesOf(one.bytes);
    if (typeof one.folder !== 'string' || !bytes) continue;
    const folder = one.folder.replace(/\/+$/, '');
    if (folder && folder !== root.replace(/\/+$/, '')) distinct.set(folder, { folder, bytes });
  }
  const folders = [...distinct.values()].sort((a, b) => b.bytes - a.bytes);
  function split(entries: Folder[]): Folder[] {
    const outer = entries.filter(({ folder }) => !entries.some((parent) => folder.startsWith(`${parent.folder}/`)));
    return outer.flatMap((parent) => {
      if (parent.bytes <= used / 2) return [parent];
      const children = entries.filter((one) => one.folder.startsWith(`${parent.folder}/`));
      if (!children.length) return [parent];
      const ranked = split(children);
      const rest = parent.bytes - ranked.reduce((sum, child) => sum + child.bytes, 0);
      if (rest < 0) return [parent];
      if (rest) ranked.push({ folder: `Other in ${parent.folder}`, bytes: rest });
      return ranked;
    });
  }
  const top = split(folders).sort((a, b) => b.bytes - a.bytes);
  return { top, folders };
}

export function mainMount(measured: unknown) {
  const disks = isRecord(measured) ? recordsOf(measured.disks) : [];
  const mount = disks.find((d) => d.mount === '/' || (Array.isArray(d.mounts) && d.mounts.includes('/')))?.mount ?? disks[0]?.mount;
  if (typeof mount !== 'string') throw new ToolError('No disk readings are available on this server.');
  return mount;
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
  const focus = typeof measured.folder === 'string' && measured.folder !== '/' ? measured.folder : undefined;
  const accounted = bytesOf(disk.accountedBytes);
  const { folders, top } = rankedFolders(disk.folders, focus ?? String(disk.mount), focus ? (accounted ?? used) : used);
  const others = disks.flatMap((other) => {
    const size = bytesOf(other.sizeBytes);
    const taken = bytesOf(other.usedBytes);
    if (other === disk || typeof other.mount !== 'string' || !size || taken === undefined) return [];
    return [{ title: other.mount === '/' ? 'Main disk' : other.mount, used: taken, total: size }];
  });
  const kinds = recordsOf(disk.categories).flatMap((one) => {
    const bytes = bytesOf(one.bytes);
    return typeof one.name === 'string' && bytes ? [{ title: sentence(one.name), used: bytes, share: share(bytes) }] : [];
  });
  kinds.sort((one, other) => other.used - one.used);
  const sum = top.reduce((total, one) => total + one.bytes, 0);
  if (accounted !== undefined && accounted > sum && (focus || accounted - sum > used / 100)) {
    top.push({ folder: focus ? `Other in ${focus}` : 'Other measured data', bytes: accounted - sum });
    top.sort((a, b) => b.bytes - a.bytes);
  }
  const limit = top.length === shownFolders + 1 ? top.length : shownFolders;
  const rest = top.slice(limit);
  const restBytes = rest.reduce((sum, { bytes }) => sum + bytes, 0);
  const rows = [
    ...top.slice(0, limit).map(({ folder, bytes }) => {
      const inside = folders.find((one) => one.folder.startsWith(`${folder}/`) && one.bytes >= bytes / 4);
      return { title: folder, used: bytes, share: share(bytes), inside: inside?.folder ?? '', insideUsed: inside?.bytes ?? 0 };
    }),
    ...(rest.length ? [{ title: `${rest.length} others`, used: restBytes, share: share(restBytes) }] : []),
  ];
  const missing = focus ? 0 : (bytesOf(disk.unaccounted) ?? Math.max(0, used - (accounted ?? sum)));
  const reasons = Array.isArray(disk.reasons) ? disk.reasons.filter((one) => typeof one === 'string') : [];
  const partial = disk.measuring !== true && (disk.partial === true || (disk.measuredAt === undefined && measured.partial === true));
  const overlap = sum > used || (accounted !== undefined && accounted > used);
  const note = [
    focus && `Only ${focus} was measured. Space used and free is for the whole disk.`,
    diskStatus(disk),
    partial && (typeof measured.reason === 'string' ? measured.reason : 'Measuring stopped early.'),
    !folders.length && !focus && disk.measuring !== true && !measured.reason && used && 'No folder breakdown is available.',
    overlap &&
      (disk.measuredAt && Number(disk.usedChangeBytes) < 0
        ? 'Disk use has fallen since these folders were measured.'
        : 'Some folders share data, so together they show more than the disk uses.'),
    !focus && missing > 0 && missing <= used / 100 && 'At most 1% of used space is unaccounted for.',
    (Number(measured.omittedMounts) > 0 || measured.truncated === true) && 'Some mounts were left out.',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    icon: 'disk',
    template: template(rows.length, kinds.length, reasons.length, others.length),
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
      note,
      disks: others,
    },
    types: {
      used: 'bytes',
      total: 'bytes',
      free: 'bytes',
      full: 'percent',
      missing: 'bytes',
      missingShare: 'percent',
      'disks.used': 'bytes',
      'disks.total': 'bytes',
      'rows.used': 'bytes',
      'rows.share': 'percent',
      'rows.insideUsed': 'bytes',
      'kinds.used': 'bytes',
      'kinds.share': 'percent',
    },
  };
}
