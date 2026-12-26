import type { AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { isRecord } from '@/common/values';
import { diskStatus } from '../agent-access/disk-use';
import { ToolError } from '../agent-access/agent-input';

type Entry = { title: string; bytes: number; remainder?: boolean };
const sumOf = (entries: Entry[]) => entries.reduce((sum, entry) => sum + entry.bytes, 0);
const bytesOf = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
const recordsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const sentence = (words: string) => {
  const plain = words.replaceAll('_', ' ').trim().replace(/\.$/, '');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/** Every name and block here is fixed, so an app or a folder can only ever be text in it. */
const template = (rows: number, reasons: number, disks: number) => `<part name="widget.header" icon="disk" detail="{own.free} free"/>
<part name="value" value="{own.used}" detail="used of {own.total}"/>
<if data="own.note"><part name="line">{own.note}</part></if>
<if data="own.full" below="0.5" not><part name="gauge" kind="bar" value="{own.full}" label="Used" warning="above 85" error="above 95"/></if>
<ul>
${
  rows
    ? `<repeat items="own.rows"><li>
<part name="group" kind="apart"><part name="name">{title}</part><part name="line">{used}</part></part>
<if data="share" below="0.5" not><part name="gauge" kind="bar" value="{share}" label="{title}"/></if>
<if data="inside"><part name="line">{insideUsed} of it in {inside}</part></if>
</li></repeat>`
    : ''
}
<if data="own.missingShare" above="1"><li>
<part name="group" kind="apart"><part name="name">Not accounted for</part><part name="line">{own.missing}</part></part>
<part name="gauge" kind="bar" value="{own.missingShare}" label="Not accounted for" warning="above 0"/>
${reasons ? `<repeat items="own.reasons"><part name="line">{text}</part></repeat>` : ''}
</li></if>
</ul>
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
  const distinct = new Map<string, Entry>();
  for (const one of recordsOf(input)) {
    const bytes = bytesOf(one.bytes);
    if (typeof one.folder !== 'string' || !bytes) continue;
    const folder = one.folder.replace(/\/+$/, '');
    if (folder && folder !== root.replace(/\/+$/, '')) distinct.set(folder, { title: folder, bytes });
  }
  const folders = [...distinct.values()].sort((a, b) => b.bytes - a.bytes);
  function split(entries: Entry[]): Entry[] {
    const outer = entries.filter(({ title }) => !entries.some((parent) => title.startsWith(`${parent.title}/`)));
    return outer.flatMap((parent) => {
      if (parent.bytes <= used / 2) return [parent];
      const children = entries.filter((one) => one.title.startsWith(`${parent.title}/`));
      if (!children.length) return [parent];
      const ranked = split(children);
      const rest = parent.bytes - sumOf(ranked);
      if (rest < 0) return [parent];
      if (rest) ranked.push({ title: `Other in ${parent.title}`, bytes: rest, remainder: true });
      return ranked;
    });
  }
  return { top: split(folders), folders };
}

function compact(entries: Entry[], threshold: number, categories: boolean) {
  entries.sort((a, b) => b.bytes - a.bytes);
  const large = entries.filter((one) => one.bytes >= threshold);
  const visible = large.some((one) => !one.remainder) ? large.length : large.length + 3;
  const limit = Math.min(visible, entries.length === 6 ? 6 : 5);
  const rest = entries.slice(limit);
  if (!rest.length || (rest.length === 1 && rest[0]?.remainder)) return entries;
  const count = rest.length;
  const what = categories ? (count === 1 ? 'category' : 'categories') : count === 1 ? 'folder' : 'folders';
  const title = rest.some((one) => one.remainder) ? 'Other measured data' : `${count} smaller ${what}`;
  return [...entries.slice(0, limit), { title, bytes: sumOf(rest) }];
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
  const kinds: Entry[] = recordsOf(disk.categories).flatMap((one) => {
    const bytes = bytesOf(one.bytes);
    return typeof one.name === 'string' && bytes ? [{ title: sentence(one.name), bytes }] : [];
  });
  const categories = sumOf(kinds) > sumOf(top);
  const entries = categories ? kinds : top;
  const sum = sumOf(entries);
  if (accounted !== undefined && accounted > sum && (focus || accounted - sum > used / 100)) {
    entries.push({ title: focus ? `Other in ${focus}` : 'Other measured data', bytes: accounted - sum, remainder: true });
  }
  const threshold = (focus ? (accounted ?? used) : total) / 100;
  const rows = compact(entries, threshold, categories).map(({ title, bytes }) => {
    const inside = categories ? undefined : folders.find((one) => one.title.startsWith(`${title}/`) && one.bytes >= bytes / 4 && one.bytes < bytes);
    return { title, used: bytes, share: share(bytes), inside: inside?.title ?? '', insideUsed: inside?.bytes ?? 0 };
  });
  const missing = focus ? 0 : (bytesOf(disk.unaccounted) ?? Math.max(0, used - (accounted ?? sum)));
  const reasons = Array.isArray(disk.reasons) ? disk.reasons.filter((one) => typeof one === 'string') : [];
  const partial = disk.measuring !== true && (disk.partial === true || (disk.measuredAt === undefined && measured.partial === true));
  const overlap = sum > used || (accounted !== undefined && accounted > used);
  const note = [
    focus && `Only ${focus} was measured. Space used and free is for the whole disk.`,
    diskStatus(disk),
    partial && (typeof measured.reason === 'string' ? measured.reason : 'Measuring stopped early.'),
    !sum && !focus && disk.measuring !== true && !measured.reason && used && 'No folder breakdown is available.',
    overlap &&
      (disk.measuredAt && Number(disk.usedChangeBytes) < 0
        ? 'Disk use has fallen since this measurement.'
        : 'Some files share data, so together they show more than the disk uses.'),
    !focus && missing > 0 && missing <= used / 100 && 'At most 1% of used space is unaccounted for.',
    (Number(measured.omittedMounts) > 0 || measured.truncated === true) && 'Some mounts were left out.',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    icon: 'disk',
    template: template(rows.length, reasons.length, others.length),
    data: {
      used,
      total,
      free: bytesOf(disk.availableBytes) ?? bytesOf(disk.freeBytes) ?? Math.max(0, total - used),
      full: total ? (used / total) * 100 : 0,
      rows,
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
    },
  };
}
