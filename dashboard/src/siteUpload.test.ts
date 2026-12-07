import { describe, it, expect, beforeEach } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import {
  MAX_SITE_ENTRIES,
  blobBytes,
  buildTar,
  cleanPath,
  clearPendingUpload,
  filesFromFolder,
  filesFromZip,
  foldersOf,
  pendingUploadFor,
  phpPlaceholder,
  setPendingUpload,
  siteProblem,
  siteSummary,
  splitName,
  stripSingleTopFolder,
} from './siteUpload';

/** Read a ustar archive back: path, type and content of each entry. */
async function readTar(blob: Blob) {
  const bytes = await blobBytes(blob);
  const text = (a: number, b: number) => new TextDecoder().decode(bytes.subarray(a, b)).replace(/\0.*$/s, '');
  const out: { path: string; type: string; mode: string; uid: string; content: string; checksumOk: boolean }[] = [];
  let at = 0;
  while (at + 512 <= bytes.length && bytes.subarray(at, at + 512).some((b) => b !== 0)) {
    const h = bytes.subarray(at, at + 512);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    const size = parseInt(text(at + 124, at + 136), 8);
    const prefix = text(at + 345, at + 500);
    const name = text(at, at + 100);
    out.push({
      path: prefix ? `${prefix}/${name}` : name,
      type: String.fromCharCode(h[156]),
      mode: text(at + 100, at + 107),
      uid: text(at + 108, at + 115),
      content: new TextDecoder().decode(bytes.subarray(at + 512, at + 512 + size)),
      checksumOk: parseInt(text(at + 148, at + 155), 8) === sum,
    });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return { entries: out, length: bytes.length, end: bytes.subarray(at, at + 1024).every((b) => b === 0) && at + 1024 === bytes.length };
}

describe('cleanPath', () => {
  it('makes a path relative and leaves out junk and escapes', () => {
    expect(cleanPath('/site/index.html')).toBe('site/index.html');
    expect(cleanPath('site\\css\\a.css')).toBe('site/css/a.css');
    expect(cleanPath('./a//b.txt')).toBe('a/b.txt');
    expect(cleanPath('../etc/passwd')).toBeNull();
    expect(cleanPath('__MACOSX/site/._index.html')).toBeNull();
    expect(cleanPath('site/.DS_Store')).toBeNull();
    expect(cleanPath('')).toBeNull();
  });
});

describe('stripSingleTopFolder', () => {
  it('drops the one folder every file is in, once', () => {
    expect(stripSingleTopFolder([{ path: 'site/index.html' }, { path: 'site/dist/a.js' }]).map((f) => f.path)).toEqual(['index.html', 'dist/a.js']);
    expect(stripSingleTopFolder([{ path: 'index.html' }, { path: 'css/a.css' }]).map((f) => f.path)).toEqual(['index.html', 'css/a.css']);
    expect(stripSingleTopFolder([{ path: 'site' }]).map((f) => f.path)).toEqual(['site']);
  });
});

describe('reading a folder or a zip', () => {
  it('takes a chosen folder without its own name', () => {
    const site = filesFromFolder('my-site', [
      { file: new Blob(['<h1>hi</h1>']), path: 'my-site/index.html' },
      { file: new Blob(['x']), path: 'my-site/.DS_Store' },
      { file: new Blob(['body{}']), path: 'my-site/css/site.css' },
    ]);
    expect(site.files.map((f) => f.path)).toEqual(['index.html', 'css/site.css']);
    expect(site.bytes).toBe(17);
    expect(siteSummary(site)).toBe('2 files, 17 B');
  });

  it('unpacks a zip of a folder, stripping that folder', () => {
    const zip = zipSync({ 'blog/': new Uint8Array(), 'blog/index.php': strToU8('<?php echo 1;'), 'blog/img/logo.svg': strToU8('<svg/>'), '__MACOSX/blog/._index.php': strToU8('x') });
    const site = filesFromZip('blog.zip', zip);
    expect(site.label).toBe('blog');
    expect(site.files.map((f) => f.path).sort()).toEqual(['img/logo.svg', 'index.php']);
  });

  it('says when a file is not a zip', () => {
    expect(() => filesFromZip('notes.zip', strToU8('hello'))).toThrow(/not a .zip/);
  });
});

describe('siteProblem', () => {
  const file = (path: string) => ({ path, data: new Uint8Array(1) });
  it('refuses nothing, too much and a path too long for a plain tar', () => {
    expect(siteProblem({ label: 'x', files: [], bytes: 0 })).toMatch(/no files/);
    expect(siteProblem({ label: 'x', files: [file('a')], bytes: 300 * 1024 * 1024 })).toMatch(/at most 256 MB/);
    expect(siteProblem({ label: 'x', files: Array.from({ length: MAX_SITE_ENTRIES + 1 }, (_, i) => file(`f${i}`)), bytes: 1 })).toMatch(/more than 10,000/);
    expect(siteProblem({ label: 'x', files: [file('a'.repeat(120))], bytes: 1 })).toMatch(/too long/);
    expect(siteProblem({ label: 'x', files: [file('index.html')], bytes: 1 })).toBeNull();
  });
});

describe('splitName', () => {
  it('keeps a short name whole and splits a long one at a slash', () => {
    expect(splitName('a/b.txt')).toEqual({ name: 'a/b.txt', prefix: '' });
    const long = `${'d'.repeat(80)}/${'e'.repeat(60)}/f.txt`;
    expect(splitName(long)).toEqual({ name: `${'e'.repeat(60)}/f.txt`, prefix: 'd'.repeat(80) });
    expect(splitName('x'.repeat(101))).toBeNull();
  });
});

describe('buildTar', () => {
  it('writes every folder, then the files, as plain ustar entries the server accepts', async () => {
    const files = [
      { path: 'index.html', data: new Blob(['<h1>hi</h1>']) },
      { path: 'css/deep/site.css', data: strToU8('body{}') },
    ];
    expect(foldersOf(files)).toEqual(['css', 'css/deep']);
    const tar = await readTar(buildTar(files, 0));
    expect(tar.entries.map((e) => [e.path, e.type])).toEqual([
      ['css/', '5'],
      ['css/deep/', '5'],
      ['index.html', '0'],
      ['css/deep/site.css', '0'],
    ]);
    expect(tar.entries.every((e) => e.checksumOk)).toBe(true);
    expect(tar.entries.map((e) => e.mode)).toEqual(['0000755', '0000755', '0000644', '0000644']);
    expect(tar.entries[2].content).toBe('<h1>hi</h1>');
    expect(tar.entries[3].content).toBe('body{}');
    expect(tar.end).toBe(true);
  });

  it('puts a long path in the prefix', async () => {
    const path = `${'d'.repeat(80)}/${'e'.repeat(60)}/f.txt`;
    const tar = await readTar(buildTar([{ path, data: strToU8('x') }]));
    expect(tar.entries.at(-1)!.path).toBe(path);
  });
});

describe('phpPlaceholder', () => {
  it('is one index.php saying where the files go, and nothing about the server', () => {
    const site = phpPlaceholder('/app');
    expect(site.files.map((f) => f.path)).toEqual(['index.php']);
    const page = new TextDecoder().decode(site.files[0].data as Uint8Array);
    expect(page).toContain('/app');
    expect(page).toContain('Files');
    expect(page).not.toMatch(/phpinfo|<\?php/);
  });
});

describe('pending uploads', () => {
  beforeEach(() => clearPendingUpload('d1'));
  it('keeps one per server until cleared', () => {
    expect(pendingUploadFor('d1')).toBeNull();
    const upload = { site: phpPlaceholder('/app'), webRoot: '/app', clear: false };
    setPendingUpload('d1', upload);
    expect(pendingUploadFor('d1')).toBe(upload);
    clearPendingUpload('d1');
    expect(pendingUploadFor('d1')).toBeNull();
  });
});
