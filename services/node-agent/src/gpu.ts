import { execFile } from 'node:child_process';
import type { NodeGpu } from 'shared';

// The node's NVIDIA GPUs, read with `nvidia-smi`.
//
// The agent sees a GPU only when its container runs with the nvidia runtime
// (deploy/community/docker-compose.gpu.yml, which the installer adds when the
// host has one). Without it there is no `nvidia-smi` in the container at all,
// and the node simply reports no GPUs — once that is known the agent stops
// asking, so a host without a GPU pays nothing for this.

/** The fields asked for, in the order `parseNvidiaSmi` reads them. */
export const NVIDIA_SMI_ARGS = [
  '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu',
  '--format=csv,noheader,nounits',
];

/** More cards than any real host has; a reply past it is not trusted further. */
export const MAX_GPUS = 16;
const MAX_NAME = 128;

/** A figure, or undefined for `[N/A]`, `[Not Supported]`, blanks and anything not a finite non-negative number. */
function amount(field: string): number | undefined {
  const value = field.trim();
  if (!/^\d+(\.\d+)?$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The cards in `nvidia-smi`'s CSV reply (pure). A line that does not parse is
 * skipped, not guessed at. The name is the middle of the line, so a model name
 * with a comma in it still reads right.
 */
export function parseNvidiaSmi(stdout: string): NodeGpu[] {
  const gpus: NodeGpu[] = [];
  for (const line of stdout.split('\n')) {
    if (gpus.length >= MAX_GPUS) break;
    const fields = line.split(',');
    if (fields.length < 6) continue;
    const index = amount(fields[0]);
    const tail = fields.slice(-4);
    // eslint-disable-next-line no-control-regex
    const name = fields.slice(1, -4).join(',').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME);
    if (index === undefined || !Number.isInteger(index) || !name) continue;
    const [util, memUsed, memTotal, temp] = tail.map(amount);
    gpus.push({
      index,
      name,
      ...(util !== undefined && util <= 100 ? { utilPercent: util } : {}),
      ...(memUsed !== undefined ? { memUsedMb: memUsed } : {}),
      ...(memTotal !== undefined ? { memTotalMb: memTotal } : {}),
      ...(temp !== undefined ? { temperatureC: temp } : {}),
    });
  }
  return gpus;
}

/** Runs `nvidia-smi` with these arguments and answers its stdout; rejects as `execFile` does. */
export type RunNvidiaSmi = (args: string[]) => Promise<string>;

export const runNvidiaSmi: RunNvidiaSmi = (args) =>
  new Promise((resolve, reject) => {
    // A hung driver must not hold up the heartbeat; the reply is a few lines.
    execFile('nvidia-smi', args, { timeout: 3000, maxBuffer: 64 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/**
 * A reader for the heartbeat: the node's GPUs, or undefined when it has none
 * to report. `nvidia-smi` missing (ENOENT) is final — it cannot appear while
 * the container runs — so the reader stops asking. Any other failure (the
 * driver not answering, a timeout) is this beat only, and is logged once
 * until a reading succeeds again.
 */
export function createGpuReader(run: RunNvidiaSmi = runNvidiaSmi, log: (msg: string) => void = console.log): () => Promise<NodeGpu[] | undefined> {
  let absent = false;
  let failing = false;
  return async () => {
    if (absent) return undefined;
    try {
      const gpus = parseNvidiaSmi(await run(NVIDIA_SMI_ARGS));
      if (failing) log('[node-agent] nvidia-smi answers again');
      failing = false;
      return gpus.length ? gpus : undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        absent = true;
        // Said once, so "why does the panel show no GPU" has an answer.
        log('[node-agent] no nvidia-smi in this container: reporting no GPU (a GPU host needs docker-compose.gpu.yml)');
        return undefined;
      }
      if (!failing) log(`[node-agent] nvidia-smi failed, reporting no GPU until it answers: ${(err as Error).message.split('\n')[0]}`);
      failing = true;
      return undefined;
    }
  };
}
