import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UpdateTerminal } from '@/modules/updates/pages/update-terminal';
import { LogsTerminal } from './logs-terminal';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let height = 0;
beforeEach(() => {
  height = 1000;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  let top = 0;
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => top);
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((next) => {
    top = Math.min(next, height - 200);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const texts = ['one', 'two', 'three', 'four'];
it.each([
  [
    'app logs',
    (lines: number) => (
      <LogsTerminal logs={texts.slice(0, lines).map((text, id) => ({ id, text }))} maxLines={300} onMaxLinesChange={() => undefined} />
    ),
  ],
  [
    'update output',
    (lines: number) => (
      <UpdateTerminal state="running" output={{ text: texts.slice(0, lines).join('\n'), bytes: 9, truncated: false, updatedAt: null }} />
    ),
  ],
])('%s follow the end, but never pull back somebody who goes up a little', (_, show) => {
  const { rerender } = render(show(1));
  const log = screen.getByRole('log');
  const write = (lines: number) => {
    height += 20;
    rerender(show(lines));
  };
  write(2);
  expect(log.scrollTop).toBe(820);
  log.scrollTop = 810;
  fireEvent.scroll(log);
  write(3);
  expect(log.scrollTop).toBe(810);
  log.scrollTop = 840;
  fireEvent.scroll(log);
  write(4);
  expect(log.scrollTop).toBe(860);
});
