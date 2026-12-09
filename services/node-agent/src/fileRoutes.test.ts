import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createFileRouter } from './fileRoutes.js';
import type { ContainerRuntime } from './runtime.js';
import type { FileEntry } from './files.js';
import { headerChecksum } from './archive.js';

function tarOf(name: string, content: string, type = '0'): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0);
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${Buffer.byteLength(content).toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write(type, 156);
  h.write('ustar\0', 257, 'binary');
  h.write('00', 263);
  h.write('        ', 148);
  h.write(`${headerChecksum(h).toString(8).padStart(6, '0')}\0 `, 148);
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  body.write(content);
  return Buffer.concat([h, body, Buffer.alloc(1024)]);
}

// A fake runtime that records file calls and can be scripted to fail, so the
// router's status-code mapping is tested without a Docker daemon.
class FakeRuntime implements Partial<ContainerRuntime> {
  calls: string[] = [];
  fail = false;
  entries: FileEntry[] = [{ name: 'src', kind: 'dir', size: 0 }];
  content = 'hello';

  async listFiles(id: string, path: string): Promise<FileEntry[]> {
    this.calls.push(`list:${id}:${path}`);
    if (this.fail) throw new Error('No such file or directory');
    return this.entries;
  }
  async readFile(id: string, path: string): Promise<string> {
    this.calls.push(`read:${id}:${path}`);
    return this.content;
  }
  async writeFile(id: string, path: string, content: string): Promise<void> {
    this.calls.push(`write:${id}:${path}:${content}`);
  }
  written: Buffer | null = null;
  async writeFileBytes(id: string, path: string, data: Buffer): Promise<void> {
    this.calls.push(`writeBytes:${id}:${path}:${data.length}`);
    this.written = data;
  }
  bytes: Buffer = Buffer.from([0x00, 0xff, 0xc3, 0x28]);
  readError: (Error & { statusCode?: number }) | null = null;
  async readFileBytes(id: string, path: string, maxBytes: number): Promise<Buffer> {
    this.calls.push(`readBytes:${id}:${path}:${maxBytes > 0}`);
    if (this.readError) throw this.readError;
    return this.bytes;
  }
  async makeDir(id: string, path: string): Promise<void> {
    this.calls.push(`mkdir:${id}:${path}`);
  }
  async renamePath(id: string, from: string, to: string): Promise<void> {
    this.calls.push(`rename:${id}:${from}:${to}`);
  }
  extracted: Buffer | null = null;
  async extractArchive(id: string, path: string, tar: NodeJS.ReadableStream, opts: { clear: boolean }): Promise<void> {
    this.calls.push(`extract:${id}:${path}:${opts.clear}`);
    // Read it the way Docker would: to the end, failing with the stream.
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      tar.on('data', (c: Buffer) => chunks.push(c));
      tar.on('end', () => resolve());
      tar.on('error', reject);
    });
    this.extracted = Buffer.concat(chunks);
  }
  async deletePath(id: string, path: string): Promise<void> {
    this.calls.push(`delete:${id}:${path}`);
  }
}

describe('file router', () => {
  let runtime: FakeRuntime;
  let app: express.Express;

  beforeEach(() => {
    runtime = new FakeRuntime();
    app = express();
    app.use(express.json());
    app.use(createFileRouter(runtime as unknown as ContainerRuntime));
  });

  // The upload path must carry bytes, not a decoded string: text decoding destroys
  // every byte that is not valid UTF-8, corrupting any binary upload (#263).
  it('writes raw bytes verbatim on the binary route', async () => {
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xc3, 0x28, 0x00, 0xff]);

    const res = await request(app)
      .put('/files/c1/binary')
      .query({ path: '/app/plugin.jar' })
      .set('content-type', 'application/octet-stream')
      .send(bytes);

    expect(res.status).toBe(204);
    expect(runtime.calls).toContain(`writeBytes:c1:/app/plugin.jar:${bytes.length}`);
    expect(runtime.written?.equals(bytes)).toBe(true);
  });

  it('refuses a binary write with no path', async () => {
    const res = await request(app)
      .put('/files/c1/binary')
      .set('content-type', 'application/octet-stream')
      .send(Buffer.from([1, 2, 3]));
    expect(res.status).toBe(400);
  });

  describe('archive upload', () => {
    const put = (query: Record<string, string>, body: Buffer, type = 'application/x-tar') =>
      request(app).put('/files/c1/archive').query(query).set('content-type', type).send(body);

    it('unpacks a checked tar with the owner the caller names', async () => {
      const res = await put({ path: '/app', clear: 'true', uid: '1000', gid: '1000' }, tarOf('index.php', '<?php'));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ files: 1, dirs: 0, bytes: 5 });
      expect(runtime.calls).toEqual(['extract:c1:/app:true']);
      expect(runtime.extracted!.subarray(108, 115).toString()).toBe('0001750');
    });

    it('does not clear unless asked', async () => {
      await put({ path: '/app' }, tarOf('a.txt', 'x'));
      expect(runtime.calls).toEqual(['extract:c1:/app:false']);
    });

    it('answers 400 with the reason for a refused entry', async () => {
      const res = await put({ path: '/app' }, tarOf('../../etc/passwd', 'x'));
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/climbs out/);
    });

    it('still answers when the refused entry comes first in a large upload', async () => {
      // The rest of the body is drained, not the connection cut, so the reason arrives.
      const body = Buffer.concat([tarOf('evil', '', '2').subarray(0, 512), Buffer.alloc(4 * 1024 * 1024)]);
      const res = await put({ path: '/app' }, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/link/);
    });

    it('answers 413 past the size cap', async () => {
      const small = express();
      small.use(createFileRouter(runtime as unknown as ContainerRuntime, { maxBytes: 1024, maxEntries: 10 }));
      const res = await request(small).put('/files/c1/archive').query({ path: '/app' }).set('content-type', 'application/x-tar').send(tarOf('a.txt', 'x'.repeat(2000)));
      expect(res.status).toBe(413);
      expect(runtime.calls).toEqual([]);
    });

    it('needs a path, a tar and a numeric owner', async () => {
      expect((await put({}, tarOf('a', 'x'))).status).toBe(400);
      expect((await put({ path: '/app' }, tarOf('a', 'x'), 'application/octet-stream')).status).toBe(415);
      expect((await put({ path: '/app', uid: 'root', gid: '0' }, tarOf('a', 'x'))).status).toBe(400);
      expect(runtime.calls).toEqual([]);
    });
  });

  it('lists a directory', async () => {
    const res = await request(app).get('/files/c1').query({ path: '/app' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ name: 'src', kind: 'dir', size: 0 }]);
    expect(runtime.calls).toContain('list:c1:/app');
  });

  it('reads a file and returns its content', async () => {
    const res = await request(app).get('/files/c1/content').query({ path: '/app/x.txt' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ path: '/app/x.txt', content: 'hello' });
  });

  it('writes, makes dirs, renames and deletes', async () => {
    expect((await request(app).put('/files/c1/content').send({ path: '/app/y.txt', content: 'hi' })).status).toBe(204);
    expect((await request(app).post('/files/c1/dir').send({ path: '/app/new' })).status).toBe(201);
    expect((await request(app).post('/files/c1/rename').send({ from: '/a', to: '/b' })).status).toBe(200);
    expect((await request(app).delete('/files/c1').query({ path: '/app/y.txt' })).status).toBe(204);
    expect(runtime.calls).toEqual([
      'write:c1:/app/y.txt:hi',
      'mkdir:c1:/app/new',
      'rename:c1:/a:/b',
      'delete:c1:/app/y.txt',
    ]);
  });

  it('validates required params', async () => {
    expect((await request(app).get('/files/c1/content')).status).toBe(400);
    expect((await request(app).put('/files/c1/content').send({})).status).toBe(400);
    expect((await request(app).post('/files/c1/rename').send({ from: '/a' })).status).toBe(400);
  });

  it('maps a runtime failure to 400 with the message', async () => {
    runtime.fail = true;
    const res = await request(app).get('/files/c1').query({ path: '/nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('No such file or directory');
  });

  // SFTP downloads through this route (#235): bytes must come back as they are.
  it('returns a file\'s raw bytes on the binary read route', async () => {
    const res = await request(app)
      .get('/files/c1/binary')
      .query({ path: '/data/world.dat' })
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(Buffer.compare(res.body as Buffer, runtime.bytes)).toBe(0);
    expect(runtime.calls).toEqual(['readBytes:c1:/data/world.dat:true']);
  });

  it('answers 404 when Docker has nothing at the path, 400 for other failures', async () => {
    runtime.readError = Object.assign(new Error('not found'), { statusCode: 404 });
    expect((await request(app).get('/files/c1/binary').query({ path: '/nope' })).status).toBe(404);
    runtime.readError = new Error('that path is a directory');
    const res = await request(app).get('/files/c1/binary').query({ path: '/data' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('that path is a directory');
    expect((await request(app).get('/files/c1/binary')).status).toBe(400);
  });
});
