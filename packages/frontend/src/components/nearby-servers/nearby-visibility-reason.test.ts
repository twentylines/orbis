import { expect, test } from 'bun:test';
import { nearbyUnavailableCode, nearbyUnavailableMessage } from './nearby-visibility-reason';
test('bounded unavailable reason codes stay distinct and never reflect raw host diagnostics', () => {
  for (const value of ['/private/host/socket', 'bad-cert-body', { code: 'unsupported' }, undefined])
    expect(nearbyUnavailableCode(value)).toBeUndefined();
  expect(nearbyUnavailableMessage('host-unavailable')).toContain('not running');
  expect(nearbyUnavailableMessage('unsupported')).toContain('cannot do this yet');
  expect(nearbyUnavailableMessage('https-required')).toContain('needs HTTPS');
  expect(nearbyUnavailableMessage('interface-unavailable')).toContain('No local network');
  expect(nearbyUnavailableMessage('host-unavailable')).not.toContain('HTTPS');
});
