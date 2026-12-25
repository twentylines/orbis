import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { aiUsageContents, parseAiUsage, readAiUsage } from '../ai-usage';
import { NotAvailable } from '../shared-reading';

const now = 1_798_000_000_000;
const at = now / 1000;
/** As the Host answers, with the numbers of its own recorded sample files. */
const recorded = {
  tools: [
    {
      tool: 'claude',
      today: 1_240,
      week: 5_300,
      limits: [
        { minutes: 300, used: 42, resetsAt: at + 9_000 },
        { minutes: 10_080, used: 18, resetsAt: at + 200_000 },
        { minutes: 10_080, used: 61, resetsAt: at + 200_000 },
      ],
    },
    {
      tool: 'codex',
      today: 10,
      week: 700,
      days: [90, 100, 100, 200, 200, 0, 10],
      limits: [{ minutes: 300, used: 99, resetsAt: at - 60 }],
      note: 'Its limit is not known.',
    },
  ],
};

it('shows use, what is left of the tightest limit and when it starts again', () => {
  expect(aiUsageContents(parseAiUsage(recorded), now)).toEqual({
    values: { 'ai.today': 1_250, 'ai.week': 6_000, 'ai.left': 39, 'ai.resets': 200_000 },
    lists: {
      'ai-tools': [
        {
          title: 'Claude Code',
          icon: 'mark:claude',
          today: 1_240,
          week: 5_300,
          sessionLeft: 58,
          sessionResets: 9_000,
          weekLeft: 39,
          weekResets: 200_000,
        },
        { title: 'Codex', icon: 'mark:openai', today: 10, week: 700, days: [90, 100, 100, 200, 200, 0, 10], note: 'Its limit is not known.' },
      ],
    },
  });
});

it('never guesses a limit', () => {
  const [, codex] = recorded.tools;
  const { values, lists } = aiUsageContents(parseAiUsage({ tools: [codex] }), now);
  expect(values).toEqual({ 'ai.today': 10, 'ai.week': 700, 'ai.days': [90, 100, 100, 200, 200, 0, 10] });
  expect(lists['ai-tools']?.[0]).not.toHaveProperty('sessionLeft');
});

it('says so while it still counts, and when neither tool was ever used', () => {
  expect(() => aiUsageContents(parseAiUsage({ counting: true, tools: [] }))).toThrow('counting the AI usage for the first time');
  expect(() => aiUsageContents(parseAiUsage({ tools: [] }))).toThrow(NotAvailable);
});

it.each([
  { tools: [{ tool: 'other', today: 1, week: 1, limits: [] }] },
  { tools: [{ tool: 'claude', today: -1, week: 1, limits: [] }] },
  { tools: [{ tool: 'claude', today: 1, week: 1, limits: [{ minutes: 300, used: 'much', resetsAt: 1 }] }] },
  { tools: 'none' },
])('refuses an answer that is not what the Host promises', (answer) => expect(() => parseAiUsage(answer)).toThrow());

it('explains what is missing when the Host is not there or too old', async () => {
  await expect(readAiUsage(undefined)).rejects.toThrow('Connect the Orbis host service');
  const folder = await mkdtemp(path.join(tmpdir(), 'orbis-ai-'));
  const socket = path.join(folder, 'host.sock');
  const server = http.createServer((_request, response) => response.writeHead(404).end('{}'));
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    await expect(readAiUsage(socket)).rejects.toThrow('Update the Orbis host service');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(folder, { recursive: true });
  }
});
