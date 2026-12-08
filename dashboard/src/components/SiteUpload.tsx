import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { listApps, uploadArchive, type AppEntry } from '../api';
import {
  blobBytes,
  buildTar,
  clearPendingUpload,
  filesFromFolder,
  filesFromZip,
  pendingUploadFor,
  siteProblem,
  siteSummary,
  type PathedFile,
  type SiteFiles,
} from '../siteUpload';

// The site upload, the browser half: choose a folder or a .zip (or drop one),
// see it as one line, and send it as a tar. Used by the wizard's Source step,
// the new server's page (the upload waiting for it to run) and the Files tab.

async function readZip(file: File): Promise<SiteFiles> {
  return filesFromZip(file.name, await blobBytes(file));
}

/** A chosen folder: every file carries the folder's name first, which is stripped. */
function readFolder(list: FileList): SiteFiles {
  const files = Array.from(list);
  const label = files[0]?.webkitRelativePath.split('/')[0] || 'folder';
  return filesFromFolder(label, files.map((f) => ({ file: f, path: f.webkitRelativePath || f.name })));
}

// The File System API's entries, as much of it as a drop needs.
interface DropEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?(ok: (f: File) => void, fail: (e: unknown) => void): void;
  createReader?(): { readEntries(ok: (e: DropEntry[]) => void, fail: (e: unknown) => void): void };
}

async function walk(entry: DropEntry, out: PathedFile[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject));
    out.push({ file, path: entry.fullPath });
  } else if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    // readEntries answers in batches until an empty one.
    for (;;) {
      const batch = await new Promise<DropEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) break;
      for (const e of batch) await walk(e, out);
    }
  }
}

/** A dropped .zip, folder or files. */
async function readDrop(dt: DataTransfer): Promise<SiteFiles | null> {
  const entries: DropEntry[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    const entry = (item.webkitGetAsEntry?.() ?? null) as unknown as DropEntry | null;
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) {
    const files = Array.from(dt.files ?? []);
    if (files.length === 1 && /\.zip$/i.test(files[0].name)) return readZip(files[0]);
    return files.length ? filesFromFolder('dropped files', files.map((f) => ({ file: f, path: f.name }))) : null;
  }
  if (entries.length === 1 && entries[0].isFile && /\.zip$/i.test(entries[0].name) && dt.files[0]) return readZip(dt.files[0]);
  const picked: PathedFile[] = [];
  for (const e of entries) await walk(e, picked);
  const label = entries.length === 1 && entries[0].isDirectory ? entries[0].name : 'dropped files';
  return filesFromFolder(label, picked);
}

/**
 * The two pickers and the drop handling, for a caller to lay out. `onPicked`
 * gets files that can be uploaded; anything else goes to `onError` in words.
 */
export function useSitePicker(onPicked: (site: SiteFiles) => void, onError: (message: string) => void) {
  const folderInput = useRef<HTMLInputElement | null>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [over, setOver] = useState(false);

  const take = async (read: () => Promise<SiteFiles | null> | SiteFiles | null) => {
    setReading(true);
    try {
      const site = await read();
      if (!site) return;
      const problem = siteProblem(site);
      if (problem) onError(problem);
      else onPicked(site);
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Those files could not be read');
    } finally {
      setReading(false);
    }
  };

  const inputs: ReactNode = (
    <>
      <input
        ref={(el) => {
          folderInput.current = el;
          // Not in React's types; the browsers that matter all know it.
          el?.setAttribute('webkitdirectory', '');
        }}
        type="file"
        hidden
        multiple
        data-testid="site-folder-input"
        onChange={(e) => {
          const list = e.target.files;
          if (list?.length) void take(() => readFolder(list));
          e.target.value = '';
        }}
      />
      <input
        ref={zipInput}
        type="file"
        hidden
        accept=".zip,application/zip"
        data-testid="site-zip-input"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void take(() => readZip(f));
          e.target.value = '';
        }}
      />
    </>
  );

  const dropProps = {
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      setOver(true);
    },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setOver(false);
      const dt = e.dataTransfer;
      void take(() => readDrop(dt));
    },
  };

  return {
    chooseFolder: () => folderInput.current?.click(),
    chooseZip: () => zipInput.current?.click(),
    inputs,
    dropProps,
    reading,
    over,
  };
}

/**
 * The wizard's optional line: [Choose folder] [Choose .zip], or what was
 * chosen with a way to take it back, and whether the web root is emptied first.
 */
export function SiteFilesField({
  site,
  onChange,
  clear,
  onClearChange,
  webRoot,
}: {
  site: SiteFiles | null;
  onChange: (site: SiteFiles | null) => void;
  clear: boolean;
  onClearChange: (clear: boolean) => void;
  webRoot: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const picker = useSitePicker(
    (s) => {
      setError(null);
      onChange(s);
    },
    setError
  );
  return (
    <div className={`wz-switchrow site-files${picker.over ? ' is-over' : ''}`} {...picker.dropProps}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <b style={{ fontSize: '.88rem' }}>Website files</b>{' '}
        <span className="subtle" style={{ fontSize: '.8rem' }}>optional</span>
        {site ? (
          <p className="site-files__line">
            <span className="mono">{site.label}</span> — {siteSummary(site)}, uploaded to <span className="mono">{webRoot}</span> once the server runs
          </p>
        ) : (
          <p className="site-files__line">{picker.reading ? 'Reading…' : 'A folder or a .zip of your site — or drop one here. You can also upload later on the Files tab.'}</p>
        )}
        {site && (
          <label className="site-files__clear">
            <input type="checkbox" checked={clear} onChange={(e) => onClearChange(e.target.checked)} /> Clear the web root first
          </label>
        )}
        {error && (
          <p role="alert" className="alert alert--error" style={{ margin: '8px 0 0', fontSize: '.8rem' }}>
            {error}
          </p>
        )}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignSelf: 'center' }}>
        {site ? (
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => onChange(null)}>
            Remove
          </button>
        ) : (
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={picker.chooseFolder} disabled={picker.reading}>
              Choose folder
            </button>
            <button type="button" className="btn btn--secondary btn--sm" onClick={picker.chooseZip} disabled={picker.reading}>
              Choose .zip
            </button>
          </>
        )}
      </div>
      {picker.inputs}
    </div>
  );
}

type UploadState = { phase: 'waiting' } | { phase: 'uploading' } | { phase: 'done'; text: string } | { phase: 'failed'; error: string };

/**
 * On a new server's page: the files the wizard chose, sent once the server
 * runs, as one compact line. Renders nothing when nothing waits.
 */
export function PendingSiteUpload({ deploymentId, running }: { deploymentId: string; running: boolean }) {
  const [upload] = useState(() => pendingUploadFor(deploymentId));
  const [state, setState] = useState<UploadState | null>(upload ? { phase: 'waiting' } : null);
  const started = useRef(false);

  const send = async () => {
    if (!upload) return;
    started.current = true;
    setState({ phase: 'uploading' });
    try {
      const done = await uploadArchive(deploymentId, upload.webRoot, buildTar(upload.site.files), upload.clear);
      clearPendingUpload(deploymentId);
      setState({ phase: 'done', text: `${done.files} ${done.files === 1 ? 'file' : 'files'} uploaded to ${upload.webRoot}.` });
    } catch (e) {
      setState({ phase: 'failed', error: e instanceof Error ? e.message : 'the upload failed' });
    }
  };

  useEffect(() => {
    if (running && upload && !started.current) void send();
    // `send` reads only what is fixed for this page; `started` keeps it to once.
  }, [running, upload]);

  if (!upload || !state) return null;
  const what = upload.site.label === 'placeholder' ? 'Placeholder page' : `Website files (${upload.site.label}, ${siteSummary(upload.site)})`;
  return (
    <p role="status" className={`alert${state.phase === 'failed' ? ' alert--error' : ''} site-upload-line`}>
      {state.phase === 'waiting' && <>{what}: waiting for the server to start…</>}
      {state.phase === 'uploading' && (
        <>
          <span className="spinner" style={{ marginRight: 8 }} />
          {what}: uploading…
        </>
      )}
      {state.phase === 'done' && <>{what}: {state.text}</>}
      {state.phase === 'failed' && (
        <>
          {what} were not uploaded: {state.error}.{' '}
          <button type="button" className="link-button" onClick={() => void send()}>
            Try again
          </button>{' '}
          ·{' '}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              clearPendingUpload(deploymentId);
              setState(null);
            }}
          >
            Dismiss
          </button>
        </>
      )}
    </p>
  );
}

/**
 * The Files tab's "Upload folder" / "Upload .zip": pick, then one line to
 * confirm — where it goes and whether that folder is emptied first (off).
 */
export function FolderUploadButtons({ deploymentId, dir, onUploaded, onError }: { deploymentId: string; dir: string; onUploaded: (message: string) => void; onError: (message: string) => void }) {
  const [site, setSite] = useState<SiteFiles | null>(null);
  const [clear, setClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const picker = useSitePicker(
    (s) => {
      setClear(false);
      setSite(s);
    },
    onError
  );

  const send = async () => {
    if (!site) return;
    setBusy(true);
    try {
      const done = await uploadArchive(deploymentId, dir, buildTar(site.files), clear);
      setSite(null);
      onUploaded(`Uploaded ${done.files} ${done.files === 1 ? 'file' : 'files'} from ${site.label}`);
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button className="btn btn--secondary btn--sm" data-ripple onClick={picker.chooseFolder} disabled={picker.reading || busy}>
        Upload folder
      </button>
      <button className="btn btn--secondary btn--sm" data-ripple onClick={picker.chooseZip} disabled={picker.reading || busy}>
        Upload .zip
      </button>
      {picker.inputs}
      {site && (
        <div className="site-upload-confirm" role="group" aria-label="Upload a folder">
          <span style={{ flex: 1, minWidth: 0 }}>
            <span className="mono">{site.label}</span> — {siteSummary(site)} → <span className="mono">{dir}</span>
          </span>
          <label className="site-files__clear">
            <input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} /> Clear this folder first
          </label>
          <button className="btn btn--primary btn--sm" onClick={() => void send()} disabled={busy}>
            {busy ? 'Uploading…' : 'Upload'}
          </button>
          <button className="btn btn--ghost btn--sm" onClick={() => setSite(null)} disabled={busy}>
            Cancel
          </button>
        </div>
      )}
    </>
  );
}

// The catalogue, asked once per page load: it changes only with a new release.
let catalogue: Promise<AppEntry[]> | null = null;

/**
 * Where a server's site files go: its catalogue entry's web root, `null` for a
 * server without one, `undefined` while the catalogue is being asked.
 */
export function useWebRoot(type: string): string | null | undefined {
  const appId = type.startsWith('app:') ? type.slice(4) : null;
  const [root, setRoot] = useState<string | null | undefined>(appId ? undefined : null);
  useEffect(() => {
    if (!appId) return setRoot(null);
    let live = true;
    catalogue ??= listApps().catch((e) => {
      catalogue = null;
      throw e;
    });
    catalogue
      .then((apps) => live && setRoot(apps.find((a) => a.id === appId)?.webRoot?.path ?? null))
      .catch(() => live && setRoot(null));
    return () => {
      live = false;
    };
  }, [appId]);
  return root;
}
