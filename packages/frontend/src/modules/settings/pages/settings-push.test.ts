import { expect, test } from 'bun:test';
import { settingsPushKeyframes } from './settings-push';

const shift = (frame: Keyframe | undefined) => Number(String(frame?.transform).match(/translate3d\((-?[\d.]+)/)?.[1]);
const trim = (frame: Keyframe | undefined) => Number(String(frame?.clipPath).match(/px (-?[\d.]+)px/)?.[1]);

test('the page underneath always ends where the page above begins', () => {
  const [width, gutter] = [338, 16];
  for (const forward of [true, false]) {
    const { index, category } = settingsPushKeyframes(width, gutter, forward);
    for (const progress of [0, 0.25, 0.5, 1]) {
      const at = (read: typeof shift, frames: Keyframe[]) => read(frames[0]) + (read(frames[1]) - read(frames[0])) * progress;
      const edge = at(shift, index) + width - at(trim, index);
      expect(edge).toBeCloseTo(at(shift, category) - gutter, 1);
    }
  }
});

test('back is the exact reverse of forward', () => {
  const forward = settingsPushKeyframes(338, 16, true);
  const back = settingsPushKeyframes(338, 16, false);
  expect(back.index).toEqual([...forward.index].reverse());
  expect(back.category).toEqual([...forward.category].reverse());
});
