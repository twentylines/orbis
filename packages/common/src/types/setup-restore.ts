export type SetupCredentials = { password: string; totpCode?: string };
export type SetupHistoryOpen = { folder: string; key: string; credentials: SetupCredentials };
export type SetupMoment = { id: string; at: number; serverName: string | null; bytes: number | null; apps: string[]; whole: boolean };
export type SetupHistory = { history: string; until: number; moments: SetupMoment[] };
export type SetupSource = { history: string; moment: string } | { importId: string; manifestSha256: string };
export type SetupRestore = SetupSource & { confirmation: 'replace-server'; credentials?: SetupCredentials };
export type SetupReview = {
  source: SetupSource;
  until: number;
  version: string;
  bytes: number;
  apps: string[];
  gone: string[];
  notes: string[];
  media: boolean;
  accounts: 'from-backup';
};
export type SetupRestoreJob = {
  id: string;
  status: 'running' | 'succeeded' | 'rolled-back';
  stage: string;
  message: string;
  canCancel: boolean;
  updatedAt: number;
  percent: number | null;
};
export type RequestEncryption = 'source-account-password' | 'separate-passphrase';
export type TransferRequest = SetupCredentials & { sourceOrigin: string; confirmRequest: true };
export type TransferApproval = SetupCredentials & { digits: string; encryption?: RequestEncryption; passphrase?: string };
type TransferEnd = 'complete' | 'rejected' | 'cancelled' | 'expired' | 'failed';
type TransferProgress = {
  version: 2;
  id: string;
  digits: string;
  expiresAt: number;
  totalBytes: number | null;
  completedBytes: number;
  message: string;
  encryption?: RequestEncryption;
  exportProgress?: { stage: string; completedBytes: number; totalBytes: number | null };
};
export type IncomingTransfer = TransferProgress & {
  status: 'awaiting-approval' | 'approving' | 'exporting' | 'ready' | 'sending' | TransferEnd;
};
export type OutgoingTransfer = TransferProgress & {
  status: 'awaiting-source-approval' | 'source-exporting' | 'receiving' | TransferEnd;
  importId: string;
  sourceOrigin: string;
  requiresReview: true;
};
export type TransferRequests = { version: 2; incoming: IncomingTransfer[]; outgoing: OutgoingTransfer[] };
export type SetupHistoryFind = { folder?: string };
export type SetupHistories = { folders: string[] };
export type SetupRestoreProgress = { id: string };
export type SetupRestoreResult = { job: SetupRestoreJob | null };
