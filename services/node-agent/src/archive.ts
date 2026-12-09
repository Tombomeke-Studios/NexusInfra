import { Transform, type TransformCallback } from 'node:stream';

// Uploading a whole folder at once (the site upload): a tar the browser built,
// checked as it streams through to Docker's putArchive. Nothing is held whole —
// a 256 MB site passes through in 512-byte headers and the data between them.
//
// Docker extracts inside the container, so a tar cannot reach the host; what
// this guards is the *container*: every entry must land inside the directory
// the upload names. So the archive may only hold plain files and directories
// with relative paths — no `..`, no absolute names, no links (a symlink is a
// way to write somewhere else on the next entry), no devices or fifos, and no
// extended headers (a PAX header can rename the entry after it, past this
// check). Each header is checked before a byte of it reaches Docker; an entry
// that fails stops the upload there, and the entries before it stay.
//
// Ownership and mode are not the uploader's to choose: every header is
// rewritten to the owner the caller names (the image's web user, from the
// catalogue) and to 0644/0755, which drops setuid/setgid/sticky bits.

const BLOCK = 512;

export interface ArchiveLimits {
  /** Largest archive, in bytes of tar (headers and padding included). */
  maxBytes: number;
  /** Most entries (files and directories). */
  maxEntries: number;
}

/** `MAX_ARCHIVE_BYTES` (default 256 MiB) and `MAX_ARCHIVE_ENTRIES` (default 10 000). */
export function archiveLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): ArchiveLimits {
  const bytes = Number(env.MAX_ARCHIVE_BYTES);
  const entries = Number(env.MAX_ARCHIVE_ENTRIES);
  return {
    maxBytes: Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 256 * 1024 * 1024,
    maxEntries: Number.isInteger(entries) && entries > 0 ? entries : 10_000,
  };
}

export interface ArchiveOwner {
  uid: number;
  gid: number;
}

/** A numeric uid/gid pair from the query, or null for none (root). Anything else is refused. */
export function parseOwner(uid: unknown, gid: unknown): ArchiveOwner | null | 'invalid' {
  if ((uid === undefined || uid === '') && (gid === undefined || gid === '')) return null;
  const u = Number(uid);
  const g = Number(gid);
  const ok = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0o7777777;
  if (typeof uid !== 'string' || typeof gid !== 'string' || !/^\d+$/.test(uid) || !/^\d+$/.test(gid) || !ok(u) || !ok(g)) return 'invalid';
  return { uid: u, gid: g };
}

export class ArchiveRejected extends Error {
  constructor(
    message: string,
    /** 413 for a cap, 400 for anything wrong with the archive itself. */
    readonly status: 400 | 413 = 400
  ) {
    super(message);
  }
}

const text = (block: Buffer, start: number, length: number) => {
  const raw = block.subarray(start, start + length);
  const nul = raw.indexOf(0);
  return raw.subarray(0, nul < 0 ? raw.length : nul).toString('utf8');
};

const octal = (block: Buffer, start: number, length: number): number | null => {
  // Base-256 (high bit set) is how tar writes sizes over 8 GB; none of ours are.
  if (block[start] & 0x80) return null;
  const s = text(block, start, length).trim();
  if (s === '') return 0;
  return /^[0-7]+$/.test(s) ? parseInt(s, 8) : null;
};

/** The sum tar stores: every header byte, with the checksum field counted as spaces. */
export function headerChecksum(block: Buffer): number {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  return sum;
}

export interface TarEntry {
  path: string;
  type: 'file' | 'dir';
  size: number;
}

/**
 * Read and check one ustar header. Returns the entry, or throws ArchiveRejected
 * saying what is wrong with it.
 */
export function checkHeader(block: Buffer): TarEntry {
  const stored = octal(block, 148, 8);
  if (stored === null || stored !== headerChecksum(block)) throw new ArchiveRejected('the archive is damaged (a header checksum does not match)');

  const flag = String.fromCharCode(block[156] || 0x30);
  const name = text(block, 0, 100);
  const isUstar = block.subarray(257, 262).toString('ascii') === 'ustar';
  const prefix = isUstar ? text(block, 345, 155) : '';
  const path = prefix ? `${prefix}/${name}` : name;

  if (flag === '1' || flag === '2') throw new ArchiveRejected(`${path} is a link; only files and folders can be uploaded`);
  if (flag === '3' || flag === '4' || flag === '6') throw new ArchiveRejected(`${path} is a device or pipe; only files and folders can be uploaded`);
  if (flag !== '0' && flag !== '5') throw new ArchiveRejected('the archive uses extended headers; only plain ustar entries are accepted');

  const size = octal(block, 124, 12);
  if (size === null) throw new ArchiveRejected(`${path} has an unreadable size`);
  if (flag === '5' && size !== 0) throw new ArchiveRejected(`${path} is a folder with content`);

  const problem = entryPathProblem(path);
  if (problem) throw new ArchiveRejected(problem);
  return { path, type: flag === '5' ? 'dir' : 'file', size };
}

/** Why an entry's path would land outside the target directory, or null when it stays inside. */
export function entryPathProblem(path: string): string | null {
  if (path === '' || path === '.' || path === './') return 'an entry has no name';
  if (path.startsWith('/')) return `${path} is an absolute path`;
  if (path.includes('\\')) return `${path} contains a backslash`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'an entry name contains a control character';
  const segments = path.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return 'an entry has no name';
  if (segments.includes('..')) return `${path} climbs out of the folder (..)`;
  return null;
}

/** The header with the owner and mode replaced, and its checksum made again. */
export function rewriteHeader(block: Buffer, entry: TarEntry, owner: ArchiveOwner | null): Buffer {
  const out = Buffer.from(block);
  const mode = block.subarray(100, 108);
  const executable = entry.type === 'dir' || ((octal(mode, 0, 8) ?? 0) & 0o111) !== 0;
  out.write(`${(executable ? 0o755 : 0o644).toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  out.write(`${(owner?.uid ?? 0).toString(8).padStart(7, '0')}\0`, 108, 'ascii');
  out.write(`${(owner?.gid ?? 0).toString(8).padStart(7, '0')}\0`, 116, 'ascii');
  // Names would be looked up in the container's passwd; the numbers are what counts.
  out.fill(0, 265, 329);
  out.write('        ', 148, 'ascii');
  out.write(`${headerChecksum(out).toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return out;
}

export interface ArchiveSummary {
  files: number;
  dirs: number;
  bytes: number;
}

/**
 * A Transform that passes a tar through, checking each header before it goes
 * on and rewriting its owner and mode. Errors with ArchiveRejected on the first
 * bad entry or cap; `summary()` says what went through.
 */
export function createArchiveGuard(limits: ArchiveLimits, owner: ArchiveOwner | null): Transform & { summary(): ArchiveSummary } {
  let pending = Buffer.alloc(0);
  let dataLeft = 0; // bytes of the current entry's data + padding still to pass
  let total = 0;
  let entries = 0;
  let zeroBlocks = 0;
  let ended = false;
  const summary: ArchiveSummary = { files: 0, dirs: 0, bytes: 0 };

  const guard = new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback) {
      total += chunk.length;
      if (total > limits.maxBytes) return done(new ArchiveRejected(`the upload is larger than ${Math.round(limits.maxBytes / 1024 / 1024)} MB`, 413));
      if (ended) return done(); // past the end marker: nothing more is extracted
      let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      pending = Buffer.alloc(0);
      try {
        while (buf.length) {
          if (dataLeft > 0) {
            const take = Math.min(dataLeft, buf.length);
            this.push(buf.subarray(0, take));
            dataLeft -= take;
            buf = buf.subarray(take);
            continue;
          }
          if (buf.length < BLOCK) {
            pending = Buffer.from(buf);
            break;
          }
          const block = buf.subarray(0, BLOCK);
          buf = buf.subarray(BLOCK);
          if (block.every((b) => b === 0)) {
            this.push(block);
            if (++zeroBlocks === 2) {
              ended = true;
              break;
            }
            continue;
          }
          if (zeroBlocks) throw new ArchiveRejected('the archive is damaged (an empty block between entries)');
          const entry = checkHeader(block);
          if (++entries > limits.maxEntries) throw new ArchiveRejected(`the upload holds more than ${limits.maxEntries} files and folders`, 413);
          if (entry.type === 'dir') summary.dirs++;
          else {
            summary.files++;
            summary.bytes += entry.size;
          }
          this.push(rewriteHeader(block, entry, owner));
          dataLeft = Math.ceil(entry.size / BLOCK) * BLOCK;
        }
      } catch (err) {
        return done(err as Error);
      }
      done();
    },
    flush(done: TransformCallback) {
      if (entries === 0) return done(new ArchiveRejected('the archive is empty'));
      if (dataLeft > 0 || pending.length > 0) return done(new ArchiveRejected('the archive ended part way through a file'));
      // An archive without its end marker, cut between entries: close it.
      if (!ended) this.push(Buffer.alloc(BLOCK * (2 - zeroBlocks)));
      done();
    },
  }) as Transform & { summary(): ArchiveSummary };
  guard.summary = () => ({ ...summary });
  return guard;
}
