import { expect, it } from 'vitest';
import { requireRecovery } from './recovery-session';
import { sentinelFixture } from './recovery-session.fixture';

it('accepts only an unlock that Sentinel still recognizes', async () => {
  const sentinel = await sentinelFixture();
  try {
    await expect(requireRecovery(sentinel.recoveryToken)).resolves.toBeUndefined();
    await expect(requireRecovery('b'.repeat(64))).rejects.toMatchObject({ status: 401 });
    for (const token of [undefined, '', 'short', { toString: () => sentinel.recoveryToken }])
      await expect(requireRecovery(token)).rejects.toMatchObject({ status: 401 });
  } finally {
    await sentinel.close();
  }
});

it('refuses when Sentinel cannot answer', async () => {
  const sentinel = await sentinelFixture();
  const socket = process.env.ORBIS_SENTINEL_SOCKET;
  await sentinel.close();
  process.env.ORBIS_SENTINEL_SOCKET = socket;
  try {
    await expect(requireRecovery(sentinel.recoveryToken)).rejects.toMatchObject({ status: 503 });
  } finally {
    delete process.env.ORBIS_SENTINEL_SOCKET;
  }
});
