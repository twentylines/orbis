import { readHostSocket } from '@/modules/system/host-socket';
import { isRecord } from '@/common/values';

const MAC = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;
let known: { until: number; asked: Promise<Map<string, string>> } | undefined;

/** The hardware address of every device on the same network that this server talked to lately. */
export function neighbours() {
  const now = Date.now();
  if (known && known.until > now) return known.asked;
  const asked = readHostSocket(
    process.env.ORBIS_HOST_SOCKET,
    '/v1/neighbours',
    (value) =>
      new Map(
        Object.entries(isRecord(value) && isRecord(value.neighbours) ? value.neighbours : {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string' && MAC.test(entry[1]),
        ),
      ),
    () => new Map<string, string>(),
  ).catch(() => new Map<string, string>());
  known = { until: now + 5000, asked };
  return asked;
}
