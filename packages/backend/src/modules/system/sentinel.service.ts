import { Injectable } from '@nestjs/common';
import { type } from 'arktype';
import { readHostSocket, sentinelSocket } from './host-socket';

const component = type({
  installedVersion: 'string | null',
  availableVersion: 'string | null',
  state: "'unknown' | 'healthy' | 'unavailable' | 'updating' | 'recovering'",
});
const answer = type({ components: { sentinel: component } });

export type SentinelStatus = typeof component.infer & { available: boolean };

const unavailable = (): SentinelStatus => ({ available: false, installedVersion: null, availableVersion: null, state: 'unknown' });

@Injectable()
export class SentinelService {
  read(): Promise<SentinelStatus> {
    return readHostSocket(
      sentinelSocket(),
      '/sentinel/api/v1/status',
      (value) => ({ available: true, ...answer.assert(value).components.sentinel }),
      unavailable,
    ).catch(unavailable);
  }
}
