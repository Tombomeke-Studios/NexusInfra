import { describe, it, expect } from 'vitest';
import { checkedGpus, gpuSummary, MAX_GPUS } from './nodeGpus.js';

const CARD = { index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 };

describe('checkedGpus', () => {
  it('keeps a well-formed card as it is', () => {
    expect(checkedGpus([CARD])).toEqual([CARD]);
  });

  it('answers an empty list for no list, or nothing usable in it', () => {
    for (const value of [undefined, null, 'gpu', {}, [], [null, 1, 'x', { name: 'no index' }, { index: 0 }]]) {
      expect(checkedGpus(value)).toEqual([]);
    }
  });

  it('leaves out a figure that is not a finite amount in range, rather than trusting it', () => {
    const [gpu] = checkedGpus([{ index: 0, name: 'Card', utilPercent: 101, memUsedMb: -1, memTotalMb: Number.POSITIVE_INFINITY, temperatureC: '38' }]);
    expect(gpu).toEqual({ index: 0, name: 'Card' });
  });

  it('drops fields it does not know', () => {
    expect(checkedGpus([{ ...CARD, uuid: 'GPU-1234', serial: 'x' }])).toEqual([CARD]);
  });

  it('strips control and bidi characters from the name and caps its length', () => {
    const [gpu] = checkedGpus([{ index: 0, name: `‮\u0007Card${'x'.repeat(200)}` }]);
    expect(gpu.name.startsWith('Card')).toBe(true);
    expect(gpu.name).toHaveLength(128);
  });

  it('keeps the first of two cards with the same index, and orders by index', () => {
    const gpus = checkedGpus([{ ...CARD, index: 1, name: 'B' }, { ...CARD, index: 0, name: 'A' }, { ...CARD, index: 1, name: 'dup' }]);
    expect(gpus.map((g) => g.name)).toEqual(['A', 'B']);
  });

  it(`keeps at most ${MAX_GPUS} cards`, () => {
    expect(checkedGpus(Array.from({ length: 100 }, (_, i) => ({ ...CARD, index: i })))).toHaveLength(MAX_GPUS);
  });
});

describe('gpuSummary', () => {
  it('is undefined for a node without a GPU', () => {
    expect(gpuSummary([])).toBeUndefined();
  });

  it('averages utilisation and adds memory up over the cards', () => {
    expect(gpuSummary([CARD, { ...CARD, index: 1, utilPercent: 50, memUsedMb: 621, memTotalMb: 8192 }])).toEqual({
      gpuPercent: 28.5,
      gpuMemUsedMb: 1000,
      gpuMemTotalMb: 10240,
    });
  });

  it('leaves out a figure no card reported, instead of calling it 0', () => {
    expect(gpuSummary([{ index: 0, name: 'Card', memTotalMb: 4096 }])).toEqual({ gpuMemTotalMb: 4096 });
  });
});
