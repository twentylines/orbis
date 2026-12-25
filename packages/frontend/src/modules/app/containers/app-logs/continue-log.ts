export type LogLines = { id: number; text: string }[];

/** Lines that were already shown keep their identity, so that only new ones are drawn and followed. */
export function continueLog(shown: LogLines, lines: string[]): LogLines {
  const known = shown.findIndex(({ text }) => text === lines[0]);
  const first = (known < 0 ? (shown.at(-1)?.id ?? -1) + 1 : shown[known]?.id) ?? 0;
  return lines.map((text, index) => ({ id: first + index, text }));
}
