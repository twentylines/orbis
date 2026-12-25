import { isKeyName } from '@runtipi/common/schemas/theme/widget-source';

const sensitive = /authorization|cookie|password|passwd|secret|token|private.?key|api.?key|bearer\s/i;

/** An app that writes down the addresses it was asked for also writes down the keys in them. */
const holdsKey = (line: string) => [...line.matchAll(/[?&;]([\w.-]{1,64})=/g)].some(([, name = '']) => isKeyName(name));

export const hideSensitiveLines = (text: string) =>
  text
    .split('\n')
    .map((line) => (sensitive.test(line) || holdsKey(line) ? '[Sensitive line hidden]' : line))
    .join('\n');
