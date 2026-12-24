import { expect, test } from 'bun:test';
import { restoreRequestsSchema } from './receiver-request-api';
import { isRestoreRequests } from './receiver-request-poll';

const id = '3a8c6a76-2040-4962-be53-5e54730576e0';
const nonce = '6c45df3e-1b2e-4f10-9e0c-22d1f7c4f212';
const fp = 'a'.repeat(64);

test('isRestoreRequests matches restoreRequestsSchema on good and bad samples', () => {
  const incoming = {
    version: 1,
    id,
    nonce,
    sourceFingerprint: fp,
    destinationFingerprint: fp,
    status: 'awaiting-approval',
    expiresAt: 1700000000000,
    totalBytes: null,
    completedBytes: 0,
  };
  const outgoing = {
    version: 1,
    id,
    importId: nonce,
    sourceOrigin: 'https://source.example.test',
    sourceFingerprint: fp,
    destinationFingerprint: fp,
    status: 'awaiting-source-approval',
    expiresAt: 1700000000000,
    totalBytes: null,
    completedBytes: 0,
    message: 'Waiting for approval',
    requiresReview: true,
    canStart: true,
  };
  const samples: unknown[] = [
    { version: 1, incoming: [], outgoing: [] },
    { version: 1, incoming: [incoming], outgoing: [outgoing] },
    {
      version: 1,
      incoming: [
        {
          ...incoming,
          status: 'ready',
          totalBytes: 1024,
          encryption: 'separate-passphrase',
          exportProgress: { stage: 'archiving', completedBytes: 512, totalBytes: 1024 },
        },
      ],
      outgoing: [
        {
          ...outgoing,
          status: 'complete',
          totalBytes: 1024,
          completedBytes: 1024,
          canStart: false,
          encryption: 'source-account-password',
        },
      ],
    },
    null,
    {},
    { version: 2, incoming: [], outgoing: [] },
    { version: 1, incoming: [], outgoing: [], extra: 1 },
    { version: 1, incoming: [{ ...incoming, status: 'ready', totalBytes: 1024 }], outgoing: [] },
    { version: 1, incoming: [{ ...incoming, encryption: undefined }], outgoing: [] },
    { version: 1, incoming: [{ ...incoming, exportProgress: undefined }], outgoing: [] },
    { version: 1, incoming: [{ ...incoming, extra: true }], outgoing: [] },
    { version: 1, incoming: [], outgoing: [{ ...outgoing, status: 'checking-approval', canStart: true }] },
    {
      version: 1,
      incoming: [],
      outgoing: [{ ...outgoing, status: 'complete', totalBytes: 100, completedBytes: 50, canStart: false, encryption: 'separate-passphrase' }],
    },
    { version: 1, incoming: [], outgoing: [{ ...outgoing, requiresReview: false }] },
    { version: 1, incoming: Array.from({ length: 17 }, () => incoming), outgoing: [] },
  ];
  for (const sample of samples) {
    expect(isRestoreRequests(sample)).toBe(restoreRequestsSchema.allows(sample));
  }
});
