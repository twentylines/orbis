const sensitive = /authorization|cookie|password|passwd|secret|token|private.?key|api.?key|bearer\s/i;

export const hideSensitiveLines = (text: string) =>
  text
    .split('\n')
    .map((line) => (sensitive.test(line) ? '[Sensitive line hidden]' : line))
    .join('\n');
