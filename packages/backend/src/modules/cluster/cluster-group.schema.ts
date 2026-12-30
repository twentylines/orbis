import { type } from 'arktype';
import { type ClusterRevision, sharedSettings } from '@runtipi/common/schemas/cluster';
import { choiceSchema } from '../themes/theme-schemas';
import { syncId, syncRevision, syncValueSchemas } from './cluster-sync.schema';

export const accessSchema = type("'nobody' | 'ask' | 'all'");
const stamp = { counter: 'number.integer >= 0 & number <= 9007199254740990', author: syncId } as const;
export const groupSchema = type({ '+': 'reject', ...stamp, arrangement: "'main' | 'equal'", mainId: syncId });
export const projections = {
  ...syncValueSchemas,
  'app-updates': type({ '+': 'reject', enabled: 'boolean', rules: syncValueSchemas['app-updates'] }),
  schedules: syncValueSchemas.schedules.merge({ orbis: syncValueSchemas.schedules.get('time') }),
  theme: choiceSchema,
};
export type UpdatePreferences = { [Key in 'orbis-updates' | 'app-updates' | 'schedules']: (typeof projections)[Key]['infer'] };
export type Category = keyof typeof projections;
export const categories = Object.keys(projections) as Category[];
export const separateSchema = type
  .enumerated(...sharedSettings)
  .array()
  .atMostLength(sharedSettings.length);
const entry = type({ '+': 'reject', ...stamp, hash: syncRevision, value: 'unknown' });
export const replicaSchema = type({
  '+': 'reject',
  'customisation?': entry,
  'theme?': entry,
  'orbis-updates?': entry,
  'app-updates?': entry,
  'schedules?': entry,
});
export type Replica = typeof replicaSchema.infer;
export const newer = (a: ClusterRevision, b: ClusterRevision) => a.counter > b.counter || (a.counter === b.counter && a.author > b.author);
