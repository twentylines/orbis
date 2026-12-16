import type { OperationSnapshot } from '@/components/recovery-progress/operation-status';

// A completed reset can still report recovery while the server releases its lock.
// Only a persistently uncommitted reset can require fresh authorization.
export class ResetAuthorization {
  private since?: number | 'prompted';

  observe(snapshot: OperationSnapshot, now = Date.now()) {
    // Losing a poll must never dismiss an open confirmation or erase typed input.
    if (this.since === 'prompted' && (snapshot.unavailable || !snapshot.supported || snapshot.state === 'checking')) return;
    if (
      snapshot.state !== 'resetting' ||
      snapshot.stage !== 'recovering' ||
      snapshot.unavailable ||
      !snapshot.supported ||
      snapshot.resetGeneration !== null
    ) {
      this.since = undefined;
      return false;
    }
    this.since ??= now;
    if (this.since === 'prompted' || now - this.since < 15_000) return;
    this.since = 'prompted';
    return true;
  }
}
