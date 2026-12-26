import { expect, test } from 'vitest';
import { readPullProgress } from './pull-progress';

const said = (seconds: [number, string][]) => {
  const percents: number[] = [];
  let time = 0;
  const read = readPullProgress(
    (percent) => percents.push(percent),
    () => time,
  );
  for (const [second, text] of seconds) {
    time = second * 1000 + 1_000_000;
    read(text);
  }
  return percents;
};
const a = 'aaaaaaaaaaaa';
const b = 'bbbbbbbbbbbb';

test('counts the finished steps of the layers Compose names', () => {
  expect(
    said([
      [0, ` Image demo:1 Pulling \n ${a} Pulling fs layer 0B\n ${b} Pulling fs layer 0B\n cccccccccccc Already exists 0B\n`],
      [3, ` ${a} Downloading 12.3MB\n`],
      [6, ` ${a} Download complete 0B\n`],
      [9, ` ${b} Download complete 0B\n ${a} Pull complete 0B\n`],
      [12, ` ${b} Pull complete 0B\n Image demo:1 Pulled \n`],
    ]),
  ).toEqual([0, 25, 75, 100]);
});

test('waits until the layers are known, never goes back, and keeps quiet between', () => {
  expect(
    said([
      [0, ` ${a} Pulling fs layer 0B\n`],
      [1, ` ${a} Pull complete 0B\n ${b} Pulling fs layer 0B\n`],
      [3, ` ${a} Extracting 1MB\n`],
      [4, ` ${b} Download complete 0B\n`],
      [6, ' cccccccccccc Pulling fs layer 0B\n'],
      [9, ` ${b} Pull complete 0B\n`],
    ]),
  ).toEqual([50, 66]);
});

test('puts split lines together and ignores everything else', () => {
  expect(
    said([
      [0, ` ${a} Pulling fs la`],
      [0, 'yer 0B\n'],
      [4, ` ${a} Download com`],
      [7, 'plete 0B\nsecret=1\n'],
    ]),
  ).toEqual([0, 50]);
  expect(
    said([
      [0, 'manifest unknown\n'],
      [9, `${'x'.repeat(5000)}\n`],
    ]),
  ).toEqual([]);
});
