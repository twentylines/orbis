import { ordinaryUpdateFailure, verifyOrdinaryUpdateResult } from '../apps/app-update-commit';
import { operationResults } from './operation-results';

export const { read: readOrdinaryUpdateResult, retain: retainOrdinaryUpdateResult } = operationResults({
  folder: 'ordinary-results',
  verify: verifyOrdinaryUpdateResult,
  failure: ordinaryUpdateFailure,
});
