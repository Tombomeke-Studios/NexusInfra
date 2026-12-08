import { unzipSync } from 'fflate';
import { formatBytes } from './format';

// The site upload, the pure half: a chosen folder or .zip becomes a list of
// files, and the list becomes the plain tar `PUT /deployments/:id/files/archive`
// takes. The browser does the unpacking, so the server only ever sees one
// format, which it checks entry by entry (the agent's archive.ts).

export interface SiteFile {
  /** Relative, `/`-separated, never starting with `/` or holding `..`. */
  path: string;
  data: Blob | Uint8Array;
}

export interface SiteFiles {
  /** What was chosen, for the summary line: a folder or .zip name. */
  label: string;
  files: SiteFile[];
  bytes: number;
}

/** The API's caps (MAX_ARCHIVE_BYTES / MAX_ARCHIVE_ENTRIES defaults), checked here first. */
export const MAX_SITE_BYTES = 256 * 1024 * 1024;
export const MAX_SITE_ENTRIES = 10_000;

/** Files every OS drops in a folder or zip that no site wants. */
const JUNK = [/(^|\/)__MACOSX(\/|$)/, /(^|\/)\.DS_Store$/, /(^|\/)Thumbs\.db$/, /(^|\/)desktop\.ini$/i];

/** A path made relative and `/`-separated, or null for one to leave out (junk, `..`, empty). */
export function cleanPath(raw: string): string | null {
  const segments = raw.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  const path = segments.join('/');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  return JUNK.some((re) => re.test(path)) ? null : path;
}

/**
 * Drop one folder every file is in: `my-site/index.html` → `index.html`. A zip
 * of a folder holds the folder, and a chosen folder names itself in every path;
 * the site is what is inside it. Only one level, and only when all share it.
 */
export function stripSingleTopFolder<T extends { path: string }>(files: T[]): T[] {
  if (files.length === 0) return files;
  const top = files[0].path.split('/')[0];
  if (!files.every((f) => f.path.startsWith(`${top}/`))) return files;
  return files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) }));
}

// isView, not instanceof: a test environment may hand over another realm's Uint8Array.
const sizeOf = (data: Blob | Uint8Array) => (ArrayBuffer.isView(data) ? data.byteLength : data.size);

function collect(label: string, raw: SiteFile[]): SiteFiles {
  const cleaned: SiteFile[] = [];
  for (const f of raw) {
    const path = cleanPath(f.path);
    if (path) cleaned.push({ path, data: f.data });
  }
  const files = stripSingleTopFolder(cleaned);
  return { label, files, bytes: files.reduce((n, f) => n + sizeOf(f.data), 0) };
}

/** A Blob's bytes. FileReader where `arrayBuffer` is missing (older Safari, jsdom). */
export function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then((b) => new Uint8Array(b));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** A `File` with the path it had in a chosen or dropped folder. */
export interface PathedFile {
  file: Blob;
  path: string;
}

/** Files from a folder picker (`webkitRelativePath`) or a drop. */
export function filesFromFolder(label: string, picked: PathedFile[]): SiteFiles {
  return collect(label, picked.map((p) => ({ path: p.path, data: p.file })));
}

/** The files in a .zip; folders come from the paths. Throws when it is not a zip. */
export function filesFromZip(label: string, zip: Uint8Array): SiteFiles {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip);
  } catch {
    throw new Error(`${label} is not a .zip file this panel can read`);
  }
  return collect(
    label.replace(/\.zip$/i, ''),
    Object.entries(entries)
      .filter(([name]) => !name.endsWith('/'))
      .map(([path, data]) => ({ path, data }))
  );
}

/** Every folder the files are in, parents first. */
export function foldersOf(files: SiteFile[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

/** Why these files cannot be uploaded, in words; null when they can. */
export function siteProblem(site: SiteFiles): string | null {
  if (site.files.length === 0) return `${site.label} holds no files.`;
  if (site.bytes > MAX_SITE_BYTES) return `${site.label} is ${formatBytes(site.bytes)}; at most ${formatBytes(MAX_SITE_BYTES)} can be uploaded at once.`;
  if (site.files.length + foldersOf(site.files).length > MAX_SITE_ENTRIES) return `${site.label} holds more than ${MAX_SITE_ENTRIES.toLocaleString('en')} files and folders.`;
  for (const f of site.files) if (!splitName(f.path)) return `${f.path} has too long a path.`;
  return null;
}

/** "42 files, 1.2 MB" */
export function siteSummary(site: SiteFiles): string {
  return `${site.files.length} ${site.files.length === 1 ? 'file' : 'files'}, ${formatBytes(site.bytes)}`;
}

const encoder = new TextEncoder();

/**
 * A ustar name: up to 100 bytes, with up to 155 more in the prefix, split at a
 * slash. Null when it does not fit — the server takes no extended headers.
 */
export function splitName(path: string): { name: string; prefix: string } | null {
  if (encoder.encode(path).length <= 100) return { name: path, prefix: '' };
  for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100 && name) return { name, prefix };
  }
  return null;
}

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, '0')}\0`;
}

/** One 512-byte ustar header. Owner 0: the server sets the real one. */
export function tarHeader(path: string, size: number, type: 'file' | 'dir', mtime: number): Uint8Array {
  const split = splitName(type === 'dir' ? `${path}/` : path);
  if (!split) throw new Error(`${path} has too long a path`);
  const h = new Uint8Array(512);
  const put = (text: string, at: number) => h.set(encoder.encode(text), at);
  put(split.name, 0);
  put(octal(type === 'dir' ? 0o755 : 0o644, 8), 100);
  put(octal(0, 8), 108);
  put(octal(0, 8), 116);
  put(octal(size, 12), 124);
  put(octal(mtime, 12), 136);
  put('        ', 148);
  put(type === 'dir' ? '5' : '0', 156);
  put('ustar\0', 257);
  put('00', 263);
  put(split.prefix, 345);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/**
 * The tar for these files: a header per folder (so the server owns them too),
 * then each file. A Blob of parts — the files' bytes are not copied into one
 * buffer, so a large site costs little memory more than the files themselves.
 */
export function buildTar(files: SiteFile[], now = Date.now()): Blob {
  const mtime = Math.floor(now / 1000);
  // Typed loosely: fflate's arrays are Uint8Array<ArrayBufferLike>, which
  // TypeScript's BlobPart does not take, though every browser does.
  const parts: (Blob | Uint8Array)[] = [];
  for (const dir of foldersOf(files)) parts.push(tarHeader(dir, 0, 'dir', mtime));
  for (const f of files) {
    const size = sizeOf(f.data);
    parts.push(tarHeader(f.path, size, 'file', mtime), f.data);
    const pad = (512 - (size % 512)) % 512;
    if (pad) parts.push(new Uint8Array(pad));
  }
  parts.push(new Uint8Array(1024));
  return new Blob(parts as BlobPart[], { type: 'application/x-tar' });
}

/**
 * What an empty PHP site shows until files arrive — where they go, nothing
 * more (never phpinfo: that tells a stranger everything about the server).
 */
export function phpPlaceholder(webRoot: string): SiteFiles {
  const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Nothing here yet</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 36rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5">
<h1>Nothing here yet</h1>
<p>This website has no files of its own. Put them in <code>${webRoot}</code>: in the panel, open this server's <b>Files</b> tab and choose <b>Upload folder</b> or <b>Upload .zip</b>, or connect with SFTP. They replace this page.</p>
</body>
</html>
`;
  return { label: 'placeholder', files: [{ path: 'index.php', data: encoder.encode(page) }], bytes: page.length };
}

// ── Waiting uploads ─────────────────────────────────────────────────────────
// What the wizard chose, kept until the new server runs and its page sends it.
// In memory only: a reload forgets it, and the Files tab is the way from there.

export interface PendingUpload {
  site: SiteFiles;
  webRoot: string;
  clear: boolean;
}

const pending = new Map<string, PendingUpload>();

export function setPendingUpload(deploymentId: string, upload: PendingUpload): void {
  pending.set(deploymentId, upload);
}

export function pendingUploadFor(deploymentId: string): PendingUpload | null {
  return pending.get(deploymentId) ?? null;
}

export function clearPendingUpload(deploymentId: string): void {
  pending.delete(deploymentId);
}
