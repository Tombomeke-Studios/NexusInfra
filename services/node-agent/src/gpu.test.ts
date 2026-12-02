import { describe, it, expect, vi } from 'vitest';
import { createGpuReader, MAX_GPUS, NVIDIA_SMI_ARGS, parseNvidiaSmi } from './gpu.js';

// What `nvidia-smi --query-gpu=… --format=csv,noheader,nounits` printed on a GTX 1050 host.
const ONE_CARD = '0, NVIDIA GeForce GTX 1050, 7, 379, 2048, 38\n';

describe('parseNvidiaSmi', () => {
  it('reads one card', () => {
    expect(parseNvidiaSmi(ONE_CARD)).toEqual([
      { index: 0, name: 'NVIDIA GeForce GTX 1050', utilPercent: 7, memUsedMb: 379, memTotalMb: 2048, temperatureC: 38 },
    ]);
  });

  it('reads every card, each on its own line', () => {
    const gpus = parseNvidiaSmi(`${ONE_CARD}1, NVIDIA RTX A4000, 93, 15000, 16376, 71\n`);
    expect(gpus.map((g) => [g.index, g.name, g.utilPercent])).toEqual([
      [0, 'NVIDIA GeForce GTX 1050', 7],
      [1, 'NVIDIA RTX A4000', 93],
    ]);
  });

  it('leaves out a figure the driver cannot report, rather than calling it 0', () => {
    expect(parseNvidiaSmi('0, Tesla T4, [N/A], 0, 15360, [Not Supported]\n')).toEqual([
      { index: 0, name: 'Tesla T4', memUsedMb: 0, memTotalMb: 15360 },
    ]);
  });

  it('keeps a model name that contains a comma', () => {
    expect(parseNvidiaSmi('0, Some GPU, Rev 2, 1, 2, 3, 4\n')[0].name).toBe('Some GPU, Rev 2');
  });

  it('skips lines that do not parse', () => {
    const out = 'No devices were found\n\n x, Card, 1, 2, 3, 4\n0, , 1, 2, 3, 4\n' + ONE_CARD;
    expect(parseNvidiaSmi(out)).toHaveLength(1);
  });

  it('refuses figures that are not plain non-negative numbers, and a utilisation above 100', () => {
    const [gpu] = parseNvidiaSmi('0, Card, 140, -5, 1e9, NaN\n');
    expect(gpu).toEqual({ index: 0, name: 'Card' });
  });

  it('strips control characters from the name and caps its length', () => {
    const [gpu] = parseNvidiaSmi(`0, Bad\u001b[31mName${'x'.repeat(300)}, 1, 2, 3, 4\n`);
    expect(gpu.name.startsWith('Bad[31mName')).toBe(true);
    expect(gpu.name.length).toBe(128);
  });

  it(`stops at ${MAX_GPUS} cards`, () => {
    const many = Array.from({ length: 40 }, (_, i) => `${i}, Card, 1, 2, 3, 4`).join('\n');
    expect(parseNvidiaSmi(many)).toHaveLength(MAX_GPUS);
  });
});

describe('createGpuReader', () => {
  it('answers the cards nvidia-smi reports, asking for the documented fields', async () => {
    const run = vi.fn(async () => ONE_CARD);
    const read = createGpuReader(run, () => {});
    expect(await read()).toHaveLength(1);
    expect(run).toHaveBeenCalledWith(NVIDIA_SMI_ARGS);
  });

  it('answers undefined, not an empty list, when no card is listed', async () => {
    expect(await createGpuReader(async () => 'No devices were found\n', () => {})()).toBeUndefined();
  });

  it('stops asking for good once nvidia-smi is not there, and says so once', async () => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' });
    });
    const log = vi.fn();
    const read = createGpuReader(run, log);
    expect(await read()).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('keeps asking after another failure, logging it once until a reading succeeds', async () => {
    const run = vi
      .fn<(args: string[]) => Promise<string>>()
      .mockRejectedValueOnce(new Error('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver'))
      .mockRejectedValueOnce(new Error('again'))
      .mockResolvedValueOnce(ONE_CARD);
    const log = vi.fn();
    const read = createGpuReader(run, log);
    expect(await read()).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(await read()).toHaveLength(1);
    expect(log.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining('could not communicate'),
      expect.stringContaining('answers again'),
    ]);
  });
});
