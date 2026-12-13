import { expect, test } from 'bun:test';
import { createFrameworkMeter } from './framework-layout-measure';

function fixture() {
  let reads = 0;
  const element = {
    style: {},
    textContent: '',
    getBoundingClientRect: () => {
      reads += 1;
      return { width: 80, height: 22 };
    },
  } as unknown as HTMLElement;
  return {
    element,
    get reads() {
      return reads;
    },
  };
}

test('reuses matching text geometry while keeping typography and locale inputs distinct', () => {
  const measured = fixture();
  const meter = createFrameworkMeter(measured.element, 'VerifiedThemeFont');
  const text = 'Workspace';
  expect(meter.forProjection('en', 2)(text, 160, 1, 'custom')).toEqual({ minWidth: 80, height: 22 });
  expect(meter.forProjection('en', 2)(text, 160, 1, 'custom')).toEqual({ minWidth: 80, height: 22 });
  expect(measured.reads).toBe(2);
  meter.forProjection('en', 2)(text, 220, 1, 'custom');
  meter.forProjection('en', 2)(text, 160, 1.5, 'custom');
  meter.forProjection('en', 2)(text, 160, 1, 'system');
  meter.forProjection('ar', 2)(text, 160, 1, 'custom');
  meter.forProjection('en', 1)(text, 160, 1, 'custom');
  expect(measured.reads).toBe(12);
  meter.clear();
  meter.forProjection('en', 2)(text, 160, 1, 'custom');
  expect(measured.reads).toBe(14);
});

test('enforces the projection work budget independently of cache eviction', () => {
  const measured = fixture();
  const meter = createFrameworkMeter(measured.element);
  const largeProjection = meter.forProjection('en', 1);
  for (let index = 0; index < 512; index++) largeProjection(String(index), 160, 1, 'system');
  expect(() => largeProjection('overflow', 160, 1, 'system')).toThrow('projection-work-budget');
  expect(largeProjection('511', 160, 1, 'system')).toEqual({ minWidth: 80, height: 22 });
  expect(measured.reads).toBe(1024);
  const nextProjection = meter.forProjection('en', 1);
  nextProjection('overflow', 160, 1, 'system');
  nextProjection('0', 160, 1, 'system');
  expect(measured.reads).toBe(1028);
});
