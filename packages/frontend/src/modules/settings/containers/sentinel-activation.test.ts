import { test, expect } from 'bun:test';
import { confirmRecoveryFile, createRecoveryFile } from './sentinel-activation';
test('activation verifies possession of the saved private key and binds the file to its secure address', async () => {
  const origin = 'https://orbis.example';
  const first = await createRecoveryFile(origin);
  const other = await createRecoveryFile(origin);
  expect(await confirmRecoveryFile(first.contents, origin, first.fingerprint)).toBe(true);
  expect(await confirmRecoveryFile(first.contents, 'https://other.example', first.fingerprint)).toBe(false);
  expect(await confirmRecoveryFile(first.contents, origin, other.fingerprint)).toBe(false);
  const crossed = JSON.stringify({ ...JSON.parse(first.contents), privateKey: JSON.parse(other.contents).privateKey });
  expect(await confirmRecoveryFile(crossed, origin, first.fingerprint)).toBe(false);
});
