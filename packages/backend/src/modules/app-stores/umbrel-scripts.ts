import { sha256Hex } from '@/common/values';

export type UmbrelSecret = { identifier: string; name: string; length: number; encoding: 'hex' | 'base64' };

const REFUSED = 'Reads server details with an Umbrel script that Orbis does not run.';
const fail = (): never => {
  throw new Error(REFUSED);
};
const assignment = /^(?:export\s+)?([A-Za-z_]\w*)=(.*)$/;
// Only this exact pipeline is understood. Everything else in a script refuses the app instead of being guessed.
const derived =
  /^\$\(\s*derive_entropy "?((?:[\w-]|\$\{(?:app_entropy_identifier|EXPORTS_APP_ID)\})+)"?(?:\s*\|\s*(?:head -c ?(\d+)|cut -c ?1-(\d+)))?(\s*\|\s*base64\s*\|\s*tr -d '\\n')?\s*\)/;

export const umbrelSecretIdentifier = (id: string) => `app-${id}-seed`;

/**
 * Reads the constants and generated secrets of an exports.sh without running it.
 * Values are Compose text: `$` is escaped and a secret is a reference to its scoped variable.
 */
export function parseUmbrelExports(source: string, id: string, scope: (name: string) => string) {
  if (source.length > 256 * 1024) fail();
  let remaining = 256 * 1024;
  const values = new Map<string, string>();
  const secrets = new Map<string, UmbrelSecret>();
  // Umbrel derives a secret from its identifier, so it stays the same when a package renames the variable that holds it.
  const secret = (match: RegExpExecArray) => {
    if ((match[1]?.length ?? 0) > 512) return fail();
    const identifier = (match[1] ?? '').replaceAll('${app_entropy_identifier}', umbrelSecretIdentifier(id)).replaceAll('${EXPORTS_APP_ID}', id);
    const length = Number(match[2] ?? match[3] ?? 64);
    const encoding = match[4] ? 'base64' : 'hex';
    // Orbis keeps 32 bytes behind a base64 secret and 64 characters behind a plain one.
    if (identifier.length > 512 || length < 32 || length > 64 || (encoding === 'base64' && length !== 32)) fail();
    const own = { [umbrelSecretIdentifier(id)]: 'APP_SEED', [`${umbrelSecretIdentifier(id)}-APP_PASSWORD`]: 'APP_PASSWORD' }[identifier];
    if (own) return length === 64 && encoding === 'hex' ? own : fail();
    const known = [...secrets.values()].find((entry) => entry.identifier === identifier);
    if (known) {
      if (known.length !== length || known.encoding !== encoding) fail();
      return known.name;
    }
    if (secrets.size >= 64) return fail();
    const created: UmbrelSecret = { identifier, name: scope(`SECRET_${sha256Hex(identifier).slice(0, 16).toUpperCase()}`), length, encoding };
    secrets.set(created.name, created);
    return created.name;
  };
  const read = (text: string) => {
    let rest = text;
    let result = '';
    while (rest) {
      const literal = /^[^$`\\"]+/.exec(rest);
      const reference = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest);
      const generated = derived.exec(rest);
      if (literal) result += literal[0];
      else if (reference) {
        const name = reference[1] ?? reference[2] ?? '';
        if (values.has(name)) result += values.get(name);
        else if (name.startsWith('DEVICE_')) result += `\${${name}}`;
        else fail();
      } else if (generated) result += `\${${secret(generated)}}`;
      else fail();
      if (result.length > remaining) fail();
      rest = rest.slice((literal ?? reference ?? generated)?.[0].length ?? fail());
    }
    return result;
  };
  for (const line of source.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const [, name, raw = ''] = assignment.exec(text) ?? [];
    if (!name) return fail();
    const value = raw.replace(/\s#.*$/, '').trim();
    const single = /^'([^']*)'$/.exec(value);
    const double = /^"(.*)"$/.exec(value);
    if (single) values.set(name, (single[1] ?? '').replaceAll('$', '$$$$'));
    else if (double) values.set(name, read(double[1] ?? ''));
    else if (/^\$\(/.test(value) || /^[\w./:@,+${}-]*$/.test(value)) values.set(name, read(value));
    else fail();
    remaining -= values.get(name)?.length ?? 0;
    if (remaining < 0) fail();
  }
  return { values, secrets };
}

const ownFolder = /\$\(readlink -f "?\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/\.\."?\)/g;

/**
 * Many hooks only create the folders of an app and hand them to its user, which Orbis does itself.
 * Returns those folders below the app directory, or nothing if a script does anything else.
 */
export function umbrelPreparedFolders(script: string) {
  const values = new Map([
    ['APP_DATA_DIR', '@'],
    ['APP_DATA_ROOT', '@/data'],
  ]);
  const folders = new Set<string>();
  const resolve = (value: string) => {
    let remaining = 16384;
    let result = value.replaceAll(ownFolder, '@');
    for (let depth = 0; depth < 4 && result.includes('$'); depth++)
      result = result.replaceAll(/\$\{([A-Z_]+)(?::-[^${}]*)?\}/g, (match, name: string) => {
        const replacement = values.get(name) ?? match;
        remaining -= replacement.length;
        return remaining < 0 ? fail() : replacement;
      });
    const plain = result.replace(/^"([^"]*)"$/, '$1');
    return result.length <= 4096 && /^@(?:\/(?!\.\.?(?:\/|$))[\w.-]+)*$/.test(plain) ? plain : undefined;
  };
  for (const line of script.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#') || /^set -[euo]+(?: pipefail)?$/.test(text) || text === 'exit 0') continue;
    const [, name, value = ''] = /^([A-Z_]+)=(.*)$/.exec(text) ?? [];
    if (name) {
      const folder = resolve(value);
      if (!folder) return;
      values.set(name, folder);
      continue;
    }
    for (const command of text.split(' && ')) {
      const [, targets] = /^(?:mkdir -p|chown (?:-R )?\d+:\d+) (.+)$/.exec(command) ?? /^\[ ! -d (\S+) \]$/.exec(command) ?? [];
      if (!targets) return;
      for (const target of targets.split(/\s+/)) {
        const folder = resolve(target);
        if (!folder) return;
        folders.add(folder.slice(2));
      }
    }
  }
  return [...folders];
}
