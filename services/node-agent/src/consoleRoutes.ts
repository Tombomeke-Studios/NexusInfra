import { Router, type Request, type Response } from 'express';
import type { ContainerRuntime } from './runtime.js';

/** The longest console line accepted; a game command is a few dozen characters. */
export const MAX_CONSOLE_LINE = 1000;

/**
 * Why a console line is refused, or null when it is fine. One line only: a line
 * break would let one request type several commands, and the console sends one.
 */
export function consoleLineProblem(line: unknown): string | null {
  if (typeof line !== 'string' || !line.trim()) return 'line is required';
  if (line.length > MAX_CONSOLE_LINE) return `a console line is at most ${MAX_CONSOLE_LINE} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(line)) return 'a console line is one line, without control characters';
  return null;
}

// Internal console input, reached only via the Orchestrator's proxy: a line
// typed into the server process itself (stdin), not a shell — `op someone` on a
// Minecraft server, where the old console ran `sh -c "op someone"`.
export function createConsoleRouter(runtime: ContainerRuntime): Router {
  const router = Router();

  router.post('/console/:containerId', async (req: Request, res: Response) => {
    const line = (req.body ?? {}).line;
    const problem = consoleLineProblem(line);
    if (problem) return res.status(400).json({ error: problem });
    try {
      const result = await runtime.sendInput(req.params.containerId, line as string);
      if (result === 'no-stdin') {
        return res.status(409).json({
          error: 'this server was created before console input existed — stop and start it once to enable it',
          code: 'no-stdin',
        });
      }
      res.json({ sent: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
