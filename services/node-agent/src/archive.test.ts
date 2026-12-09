import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import {
  ArchiveRejected,
  archiveLimitsFromEnv,
  checkHeader,
  createArchiveGuard,
  entryPathProblem,
  headerChecksum,
  parseOwner,
  type ArchiveOwner,
} from './archive.js';

/** One ustar header, as a browser (or tar) would write it. */
function header(name: string, opts: { size?: number; type?: string; mode?: number; prefix?: string; uid?: number; linkname?: string } = {}): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 'utf8');
  h.write(`${(opts.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  h.write(`${(opts.uid ?? 0).toString(8).padStart(7, '0')}\0`, 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(`${(opts.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  h.write('00000000000\0', 136, 'ascii');
  h.write(opts.type ?? '0', 156, 'ascii');
  if (opts.linkname) h.write(opts.linkname, 157, 'utf8');
  h.write('ustar\0', 257, 'binary');
  h.write('00', 263, 'ascii');
  h.write('root', 265, 'ascii');
  if (opts.prefix) h.write(opts.prefix, 345, 'utf8');
  h.write('        ', 148, 'ascii');
  h.write(`${headerChecksum(h).toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return h;
}

const pad = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
const file = (name: string, content: string, mode?: number) => [header(name, { size: Buffer.byteLength(content), mode }), pad(Buffer.from(content))];
const END = Buffer.alloc(1024);

async function run(chunks: Buffer[], owner: ArchiveOwner | null = null, limits = { maxBytes: 1024 * 1024, maxEntries: 100 }, chunkSize = 100) {
  const all = Buffer.concat(chunks);
  // Fed in small pieces, so headers arrive split across chunks.
  const pieces: Buffer[] = [];
  for (let i = 0; i < all.length; i += chunkSize) pieces.push(all.subarray(i, i + chunkSize));
  const guard = createArchiveGuard(limits, owner);
  const out: Buffer[] = [];
  guard.on('data', (c: Buffer) => out.push(c));
  const done = new Promise<void>((resolve, reject) => {
    guard.on('end', () => resolve());
    guard.on('error', reject);
  });
  Readable.from(pieces).pipe(guard);
  await done;
  return { out: Buffer.concat(out), summary: guard.summary() };
}

describe('entryPathProblem', () => {
  it('accepts relative paths inside the folder', () => {
    expect(entryPathProblem('index.html')).toBeNull();
    expect(entryPathProblem('./css/site.css')).toBeNull();
    expect(entryPathProblem('a/b/')).toBeNull();
  });
  it('refuses absolute paths, .. and odd names', () => {
    expect(entryPathProblem('/etc/passwd')).toMatch(/absolute/);
    expect(entryPathProblem('a/../../etc')).toMatch(/\.\./);
    expect(entryPathProblem('..')).toMatch(/\.\./);
    expect(entryPathProblem('a\\b')).toMatch(/backslash/);
    expect(entryPathProblem('a\nb')).toMatch(/control/);
    expect(entryPathProblem('./')).toMatch(/no name/);
  });
});

describe('checkHeader', () => {
  it('reads a file and a folder, joining the ustar prefix', () => {
    expect(checkHeader(header('index.html', { size: 5 }))).toEqual({ path: 'index.html', type: 'file', size: 5 });
    expect(checkHeader(header('img/', { type: '5', mode: 0o755 }))).toEqual({ path: 'img/', type: 'dir', size: 0 });
    expect(checkHeader(header('deep.txt', { prefix: 'a/b' })).path).toBe('a/b/deep.txt');
  });
  it('refuses links, devices and extended headers', () => {
    expect(() => checkHeader(header('evil', { type: '2', linkname: '/etc' }))).toThrow(/link/);
    expect(() => checkHeader(header('hard', { type: '1', linkname: 'x' }))).toThrow(/link/);
    expect(() => checkHeader(header('dev', { type: '3' }))).toThrow(/device/);
    expect(() => checkHeader(header('fifo', { type: '6' }))).toThrow(/device or pipe/);
    expect(() => checkHeader(header('pax', { type: 'x', size: 30 }))).toThrow(/extended/);
    expect(() => checkHeader(header('long', { type: 'L', size: 30 }))).toThrow(/extended/);
  });
  it('refuses an escaping path and a damaged header', () => {
    expect(() => checkHeader(header('../up.txt'))).toThrow(ArchiveRejected);
    expect(() => checkHeader(header('/abs.txt'))).toThrow(/absolute/);
    const damaged = header('a.txt');
    damaged[0] = 0x62;
    expect(() => checkHeader(damaged)).toThrow(/checksum/);
  });
});

describe('createArchiveGuard', () => {
  it('passes files through with owner and mode rewritten', async () => {
    const { out, summary } = await run([header('site/', { type: '5', mode: 0o777 }), ...file('site/index.php', '<?php echo 1;', 0o4755), END], { uid: 1000, gid: 1000 });
    expect(summary).toEqual({ files: 1, dirs: 1, bytes: 13 });
    const dir = out.subarray(0, 512);
    const php = out.subarray(512, 1024);
    expect(dir.subarray(100, 107).toString()).toBe('0000755');
    // setuid dropped, the executable bit kept
    expect(php.subarray(100, 107).toString()).toBe('0000755');
    expect(php.subarray(108, 115).toString()).toBe('0001750');
    expect(php.subarray(116, 123).toString()).toBe('0001750');
    expect(php.subarray(265, 269).every((b) => b === 0)).toBe(true);
    expect(checkHeader(php).path).toBe('site/index.php'); // checksum still valid
    expect(out.subarray(1024, 1024 + 13).toString()).toBe('<?php echo 1;');
    expect(out.length).toBe(512 * 3 + 1024);
  });

  it('makes plain files 0644 and owned by root without an owner', async () => {
    const { out } = await run([...file('a.txt', 'hi', 0o666), END]);
    expect(out.subarray(100, 107).toString()).toBe('0000644');
    expect(out.subarray(108, 115).toString()).toBe('0000000');
  });

  it('refuses a symlink', async () => {
    await expect(run([...file('ok.txt', 'fine'), header('link', { type: '2', linkname: '/etc/passwd' }), END])).rejects.toThrow(/link/);
  });

  it('refuses ..', async () => {
    await expect(run([...file('../../x', 'no'), END])).rejects.toThrow(/climbs out/);
  });

  it('enforces the entry cap', async () => {
    const entries = Array.from({ length: 3 }, (_, i) => file(`f${i}.txt`, 'x')).flat();
    await expect(run([...entries, END], null, { maxBytes: 1024 * 1024, maxEntries: 2 })).rejects.toMatchObject({ status: 413 });
  });

  it('enforces the size cap', async () => {
    await expect(run([...file('big.bin', 'x'.repeat(4000)), END], null, { maxBytes: 2048, maxEntries: 10 })).rejects.toMatchObject({ status: 413 });
  });

  it('refuses an archive cut part way through a file', async () => {
    const [h, body] = file('a.txt', 'x'.repeat(1000));
    await expect(run([h, body.subarray(0, 600)])).rejects.toThrow(/part way/);
  });

  it('refuses an empty archive', async () => {
    await expect(run([END])).rejects.toThrow(/empty/);
  });

  it('closes an archive that has no end marker', async () => {
    const { out } = await run([...file('a.txt', 'x')]);
    expect(out.length).toBe(1024 + 1024);
  });

  it('ignores anything after the end marker', async () => {
    const { out } = await run([...file('a.txt', 'x'), END, header('/etc/passwd')]);
    expect(out.length).toBe(1024 + 1024);
  });
});

describe('parseOwner', () => {
  it('reads a numeric pair, none, or refuses', () => {
    expect(parseOwner('1000', '1000')).toEqual({ uid: 1000, gid: 1000 });
    expect(parseOwner(undefined, undefined)).toBeNull();
    expect(parseOwner('root', '0')).toBe('invalid');
    expect(parseOwner('1000', undefined)).toBe('invalid');
    expect(parseOwner('-1', '0')).toBe('invalid');
  });
});

describe('archiveLimitsFromEnv', () => {
  it('defaults to 256 MB and 10 000 entries and reads overrides', () => {
    expect(archiveLimitsFromEnv({})).toEqual({ maxBytes: 256 * 1024 * 1024, maxEntries: 10_000 });
    expect(archiveLimitsFromEnv({ MAX_ARCHIVE_BYTES: '1000', MAX_ARCHIVE_ENTRIES: '5' })).toEqual({ maxBytes: 1000, maxEntries: 5 });
    expect(archiveLimitsFromEnv({ MAX_ARCHIVE_BYTES: 'lots', MAX_ARCHIVE_ENTRIES: '0' })).toEqual({ maxBytes: 256 * 1024 * 1024, maxEntries: 10_000 });
  });
});
