import { Router, raw, type Request, type Response } from 'express';
import type { ContainerRuntime } from './runtime.js';
import { ArchiveRejected, archiveLimitsFromEnv, createArchiveGuard, parseOwner, type ArchiveLimits } from './archive.js';

// Internal file-management HTTP for a container (#108), reached only via the
// Orchestrator's proxy on the private network. Every handler is thin: it turns a
// request into a ContainerRuntime call and maps failures to 400 (the runtime
// throws with the container's own error message, e.g. "No such file").

/**
 * Cap on a single upload. The file is held in memory as a Buffer and again inside
 * the tar, so an unbounded upload is an out-of-memory crash of the agent.
 */
const MAX_UPLOAD_BYTES = process.env.MAX_UPLOAD_BYTES || '64mb';

/** Largest file one raw read may return (#235); it is held in memory whole. */
const MAX_DOWNLOAD_BYTES = Number(process.env.MAX_DOWNLOAD_BYTES) || 256 * 1024 * 1024;

const fail = (res: Response, err: unknown) =>
  res.status(400).json({ error: err instanceof Error ? err.message : String(err) });

export function createFileRouter(runtime: ContainerRuntime, limits: ArchiveLimits = archiveLimitsFromEnv()): Router {
  const router = Router();

  // Unpack a whole folder (a tar) into a directory — the site upload. Streamed
  // through the guard in archive.ts, never held whole. `uid`/`gid` (from the
  // orchestrator, never the browser) own every entry; `clear=true` empties the
  // directory first.
  router.put('/files/:containerId/archive', async (req: Request, res: Response) => {
    const path = String(req.query.path ?? '');
    if (!path) return res.status(400).json({ error: 'path is required' });
    if (!String(req.headers['content-type'] ?? '').startsWith('application/x-tar')) {
      return res.status(415).json({ error: 'send the archive as application/x-tar' });
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      return res.status(413).json({ error: `the upload is larger than ${Math.round(limits.maxBytes / 1024 / 1024)} MB` });
    }
    const owner = parseOwner(req.query.uid, req.query.gid);
    if (owner === 'invalid') return res.status(400).json({ error: 'uid and gid must be whole numbers' });

    const guard = createArchiveGuard(limits, owner);
    let refused: ArchiveRejected | null = null;
    guard.on('error', (err) => {
      if (err instanceof ArchiveRejected) refused = err;
    });
    // Not `pipeline`: on a refused entry it would destroy the request — and the
    // socket the answer goes back on. A client that goes away destroys the guard,
    // which aborts Docker's request (runtime.extractArchive).
    req.pipe(guard);
    req.on('close', () => {
      if (!req.complete) guard.destroy(new Error('the upload ended early'));
    });
    try {
      await runtime.extractArchive(req.params.containerId, path, guard, { clear: req.query.clear === 'true' });
      res.status(200).json(guard.summary());
    } catch (err) {
      req.unpipe(guard);
      req.resume(); // drain what is left, so the answer can be read
      const rejected = refused as ArchiveRejected | null;
      if (rejected) return res.status(rejected.status).json({ error: rejected.message });
      fail(res, err);
    }
  });

  // List a directory.
  router.get('/files/:containerId', async (req: Request, res: Response) => {
    try {
      res.json(await runtime.listFiles(req.params.containerId, String(req.query.path ?? '/')));
    } catch (err) {
      fail(res, err);
    }
  });

  // Read a file's contents.
  router.get('/files/:containerId/content', async (req: Request, res: Response) => {
    const path = String(req.query.path ?? '');
    if (!path) return res.status(400).json({ error: 'path is required' });
    try {
      res.json({ path, content: await runtime.readFile(req.params.containerId, path) });
    } catch (err) {
      fail(res, err);
    }
  });

  // Create or overwrite a file.
  router.put('/files/:containerId/content', async (req: Request, res: Response) => {
    const { path, content } = req.body ?? {};
    if (typeof path !== 'string' || !path) return res.status(400).json({ error: 'path is required' });
    try {
      await runtime.writeFile(req.params.containerId, path, typeof content === 'string' ? content : '');
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  // Create or overwrite a file from raw bytes — the upload path (#263). Reading a
  // file as text and re-encoding it loses every byte that is not valid UTF-8, so
  // uploads travel as octet-stream all the way to putArchive.
  router.put(
    '/files/:containerId/binary',
    raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_BYTES }),
    async (req: Request, res: Response) => {
      const path = String(req.query.path ?? '');
      if (!path) return res.status(400).json({ error: 'path is required' });
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      try {
        await runtime.writeFileBytes(req.params.containerId, path, data);
        res.status(204).end();
      } catch (err) {
        fail(res, err);
      }
    }
  );

  // A file's raw bytes — what SFTP downloads (#235). The text read above turns
  // anything that is not UTF-8 into replacement characters.
  router.get('/files/:containerId/binary', async (req: Request, res: Response) => {
    const path = String(req.query.path ?? '');
    if (!path) return res.status(400).json({ error: 'path is required' });
    try {
      const data = await runtime.readFileBytes(req.params.containerId, path, MAX_DOWNLOAD_BYTES);
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(data.length));
      res.end(data);
    } catch (err) {
      // Docker answers 404 for a path that is not there — say so, as the SFTP
      // side needs to tell "no such file" from "something broke".
      if ((err as { statusCode?: number }).statusCode === 404) return res.status(404).json({ error: `no such file: ${path}` });
      fail(res, err);
    }
  });

  // Make a directory.
  router.post('/files/:containerId/dir', async (req: Request, res: Response) => {
    const { path } = req.body ?? {};
    if (typeof path !== 'string' || !path) return res.status(400).json({ error: 'path is required' });
    try {
      await runtime.makeDir(req.params.containerId, path);
      res.status(201).end();
    } catch (err) {
      fail(res, err);
    }
  });

  // Move / rename.
  router.post('/files/:containerId/rename', async (req: Request, res: Response) => {
    const { from, to } = req.body ?? {};
    if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) {
      return res.status(400).json({ error: 'from and to are required' });
    }
    try {
      await runtime.renamePath(req.params.containerId, from, to);
      res.status(200).json({ from, to });
    } catch (err) {
      fail(res, err);
    }
  });

  // Delete a file or directory.
  router.delete('/files/:containerId', async (req: Request, res: Response) => {
    const path = String(req.query.path ?? '');
    if (!path) return res.status(400).json({ error: 'path is required' });
    try {
      await runtime.deletePath(req.params.containerId, path);
      res.status(204).end();
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
