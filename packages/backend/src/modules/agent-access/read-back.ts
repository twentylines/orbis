import { canonicalJson, isRecord } from '@/common/values';
import { hideSecretsDeep } from './agent-secrets';

type Values = Record<string, unknown>;
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

function selected(wanted: Values, source: Values): Values {
  return Object.fromEntries(
    Object.entries(wanted).flatMap(([key, value]) => {
      const actual = source[key];
      if (!Object.hasOwn(source, key) || actual === undefined) return [];
      return [[key, isRecord(value) && isRecord(actual) && Object.keys(value).length ? selected(value, actual) : actual]];
    }),
  );
}

export async function readBack(wanted: Values, before: Values, read: () => Promise<unknown>) {
  const after = await read().catch(() => null);
  if (!isRecord(after)) return { verified: false, message: 'Orbis could not read the result. Check the current settings before trying again.' };
  const actual = selected(wanted, after);
  const changed = !same(selected(wanted, before), actual);
  const verified = same(wanted, actual);
  const message = verified
    ? changed
      ? undefined
      : 'Nothing changed because these values were already saved.'
    : 'The saved settings do not match the request. Check the current values before trying again.';
  return { verified, changed, message, current: hideSecretsDeep(actual) };
}
