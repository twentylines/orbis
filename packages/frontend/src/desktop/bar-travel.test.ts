import { expect, test } from 'bun:test';
import { DotTravel } from './bar-travel';

const dot = (x: number, y = 0) => ({ x, y, light: 1 });
const goal = (x: number, cell: number) => ({ x, y: 12, cell });
const run = (travel: DotTravel) => {
  const arrived: number[] = [];
  for (let step = 0; step < 200 && travel.busy; step++) travel.step(0.01, (cell) => arrived.push(cell));
  return arrived.sort((one, other) => one - other);
};

test('every place of the next picture gets its dot once, whether there are too few or too many', () => {
  for (const [from, to] of [
    [2, 7],
    [9, 3],
    [4, 4],
  ] as const) {
    const travel = new DotTravel();
    travel.begin(
      Array.from({ length: from }, (_, index) => dot(index * 6)),
      Array.from({ length: to }, (_, index) => goal(index * 6 + 30, index)),
    );
    expect(run(travel)).toEqual(Array.from({ length: to }, (_, index) => index));
    expect(travel.busy).toBe(false);
  }
});

test('a dot starts where it stands and is on its way in between', () => {
  const travel = new DotTravel();
  travel.begin([dot(0)], [goal(12, 5)]);
  expect(travel.now()[0]).toMatchObject({ x: 0, y: 0, light: 1 });
  expect(travel.heads(5)).toBe(true);
  travel.step(0.17, () => undefined);
  const [now] = travel.now();
  expect(now?.x).toBeGreaterThan(1);
  expect(now?.x).toBeLessThan(11);
});

test('without a next picture the dots go out where they are', () => {
  const travel = new DotTravel();
  travel.begin([dot(6), dot(12)], []);
  travel.step(0.08, () => undefined);
  expect(travel.now().map(({ x }) => x)).toEqual([6, 12]);
  expect(travel.now()[0]?.light).toBeLessThan(1);
  expect(run(travel)).toEqual([]);
});

test('a dot never crosses the picture: far away one goes out and another lights up', () => {
  const travel = new DotTravel();
  travel.begin([dot(0)], [goal(200, 1)]);
  travel.step(0.15, () => undefined);
  expect(travel.now().map(({ x }) => x)).toEqual([200, 0]);
});

test('the same picture in another place moves as a whole', () => {
  const travel = new DotTravel();
  travel.begin([dot(0), dot(6)], [goal(120, 1), goal(126, 2)], true);
  travel.step(0.2, () => undefined);
  const [one, other] = travel.now();
  expect((other?.x ?? 0) - (one?.x ?? 0)).toBeCloseTo(6);
});
