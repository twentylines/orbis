import { freshInstallFailure, verifyFreshInstallResult } from '../apps/app-fresh-commit';
import { operationResults } from './operation-results';

/** Kept in the migration-journal namespace, which portable backups already leave out. */
export const { read: readFreshInstallResult, retain: retainFreshInstallResult } = operationResults({
  folder: 'state/orbis-app-migrations/install-results',
  verify: verifyFreshInstallResult,
  failure: freshInstallFailure,
});
