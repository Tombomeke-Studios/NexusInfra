import { describe, it, expect } from 'vitest';
import { formatMb, formatRate, gridValues, nearest, niceMax, pathOf, percentOf, readoutLeft, segments, timeTicks } from './history';

const MIN = 60_000;

describe('segments', () => {
  const from = 0;
  const to = 10 * MIN;

  it('draws consecutive buckets as one line', () => {
    const runs = segments([{ t: 0, v: 0 }, { t: MIN, v: 50 }, { t: 2 * MIN, v: 100 }], from, to, MIN, 100);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual([{ x: 0, y: 1 }, { x: 0.1, y: 0.5 }, { x: 0.2, y: 0 }]);
  });

  it('breaks the line where buckets are missing, instead of bridging the gap', () => {
    const runs = segments([{ t: 0, v: 10 }, { t: MIN, v: 10 }, { t: 5 * MIN, v: 10 }], from, to, MIN, 100);
    expect(runs.map((r) => r.length)).toEqual([2, 1]);
  });

  it('breaks the line at a value that was not measured', () => {
    const runs = segments([{ t: 0, v: 10 }, { t: MIN, v: null }, { t: 2 * MIN, v: 10 }], from, to, MIN, 100);
    expect(runs.map((r) => r.length)).toEqual([1, 1]);
  });

  it('keeps values inside the plot', () => {
    const [run] = segments([{ t: 0, v: 250 }], from, to, MIN, 100);
    expect(run[0].y).toBe(0);
  });

  it('draws nothing for an empty window or scale', () => {
    expect(segments([{ t: 0, v: 1 }], 5, 5, MIN, 100)).toEqual([]);
    expect(segments([{ t: 0, v: 1 }], from, to, MIN, 0)).toEqual([]);
  });
});

describe('pathOf', () => {
  it('scales a run into the box', () => {
    expect(pathOf([{ x: 0, y: 1 }, { x: 0.5, y: 0 }], 200, 100)).toBe('M0.0,100.0 L100.0,0.0');
  });
});

describe('axis helpers', () => {
  it('rounds the top of a data-scaled axis up to 1, 2 or 5 × 10ⁿ', () => {
    expect(niceMax([0, 3.2])).toBe(5);
    expect(niceMax([140])).toBe(200);
    expect(niceMax([1000])).toBe(1000);
    expect(niceMax([null, 0])).toBe(1);
  });

  it('draws the 25, 50 and 75 % lines between the ends', () => {
    expect(gridValues(100)).toEqual([0, 25, 50, 75, 100]);
    expect(gridValues(8)).toEqual([0, 2, 4, 6, 8]);
  });

  it('spreads five time labels across the window', () => {
    expect(timeTicks(0, 400)).toEqual([0, 100, 200, 300, 400]);
  });

  it('finds the nearest measured time for the hover read-out', () => {
    expect(nearest([0, 60, 120], 80)).toBe(60);
    expect(nearest([], 5)).toBeNull();
  });
});

describe('wording', () => {
  it('reads a share only when the whole is known', () => {
    expect(percentOf(1, 4)).toBe(25);
    expect(percentOf(1, null)).toBeNull();
    expect(percentOf(1, 0)).toBeNull();
  });

  it('words rates and sizes', () => {
    expect(formatRate(3.25)).toBe('3.3 KB/s');
    expect(formatRate(820)).toBe('820 KB/s');
    expect(formatRate(1536)).toBe('1.5 MB/s');
    expect(formatMb(512)).toBe('512 MB');
    expect(formatMb(3584)).toBe('3.5 GB');
  });
});

describe('readoutLeft', () => {
  it('sits right of the line when it fits there', () => {
    expect(readoutLeft(20, 100, 300)).toBe(28);
  });

  it('moves left of the line when the right side is too narrow', () => {
    expect(readoutLeft(250, 100, 300)).toBe(142);
  });

  it('stays inside the plot when neither side fits, as on a phone', () => {
    // 260px plot, 216px read-out, line just left of the middle: the case that overflowed.
    const left = readoutLeft(117, 216, 260);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + 216).toBeLessThanOrEqual(260);
  });

  it('starts at the left edge when the read-out is wider than the plot', () => {
    expect(readoutLeft(50, 400, 300)).toBe(0);
  });
});
