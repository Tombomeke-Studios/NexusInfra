import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { zipSync, strToU8 } from 'fflate';
import { FolderUploadButtons, PendingSiteUpload, SiteFilesField, useWebRoot } from './SiteUpload';
import { clearPendingUpload, pendingUploadFor, setPendingUpload, type SiteFiles } from '../siteUpload';

const uploadArchive = vi.fn();
const listApps = vi.fn();
vi.mock('../api', () => ({
  uploadArchive: (...args: unknown[]) => uploadArchive(...args),
  listApps: () => listApps(),
}));

const siteZip = () =>
  new File([zipSync({ 'my-site/index.html': strToU8('<h1>hi</h1>'), 'my-site/css/a.css': strToU8('body{}') })], 'my-site.zip', { type: 'application/zip' });

function Field() {
  const [site, setSite] = useState<SiteFiles | null>(null);
  const [clear, setClear] = useState(true);
  return <SiteFilesField site={site} onChange={setSite} clear={clear} onClearChange={setClear} webRoot="/usr/share/nginx/html" />;
}

beforeEach(() => {
  uploadArchive.mockReset();
  listApps.mockReset();
  clearPendingUpload('d1');
});

describe('SiteFilesField (the wizard)', () => {
  it('offers a folder or a .zip, then shows what was chosen on one line', async () => {
    render(<Field />);
    expect(screen.getByRole('button', { name: 'Choose folder' })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('site-zip-input'), { target: { files: [siteZip()] } });
    expect(await screen.findByText(/2 files, 17 B, uploaded to/)).toBeInTheDocument();
    expect(screen.getByText('my-site')).toBeInTheDocument();
    // Cleared first unless unticked, at creation.
    expect(screen.getByRole('checkbox', { name: 'Clear the web root first' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByRole('button', { name: 'Choose .zip' })).toBeInTheDocument();
  });

  it('takes a chosen folder, without the folder\'s own name', async () => {
    render(<Field />);
    const file = new File(['<h1>hi</h1>'], 'index.html');
    Object.defineProperty(file, 'webkitRelativePath', { value: 'public/index.html' });
    fireEvent.change(screen.getByTestId('site-folder-input'), { target: { files: [file] } });
    expect(await screen.findByText('public')).toBeInTheDocument();
    expect(screen.getByText(/1 file, 11 B/)).toBeInTheDocument();
  });

  it('says so when the file is not a zip', async () => {
    render(<Field />);
    fireEvent.change(screen.getByTestId('site-zip-input'), { target: { files: [new File(['hello'], 'notes.zip')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('notes.zip is not a .zip file');
  });
});

describe('PendingSiteUpload (the new server\'s page)', () => {
  const site: SiteFiles = { label: 'my-site', files: [{ path: 'index.html', data: strToU8('<h1>hi</h1>') }, { path: 'a.css', data: strToU8('x') }], bytes: 12 };

  it('waits for the server to run, then uploads once to the web root', async () => {
    setPendingUpload('d1', { site, webRoot: '/app', clear: true });
    uploadArchive.mockResolvedValue({ files: 2, dirs: 0, bytes: 12 });
    const { rerender } = render(<PendingSiteUpload deploymentId="d1" running={false} />);
    expect(screen.getByRole('status')).toHaveTextContent('Website files (my-site, 2 files, 12 B): waiting for the server to start');
    expect(uploadArchive).not.toHaveBeenCalled();
    rerender(<PendingSiteUpload deploymentId="d1" running />);
    expect(await screen.findByText(/2 files uploaded to \/app/)).toBeInTheDocument();
    expect(uploadArchive).toHaveBeenCalledTimes(1);
    expect(uploadArchive.mock.calls[0].slice(0, 2)).toEqual(['d1', '/app']);
    expect(uploadArchive.mock.calls[0][2]).toBeInstanceOf(Blob);
    expect(uploadArchive.mock.calls[0][3]).toBe(true);
    expect(pendingUploadFor('d1')).toBeNull();
  });

  it('says why it failed and tries again on request', async () => {
    setPendingUpload('d1', { site, webRoot: '/app', clear: false });
    uploadArchive.mockRejectedValueOnce(new Error('the upload is larger than 256 MB')).mockResolvedValueOnce({ files: 2, dirs: 0, bytes: 12 });
    render(<PendingSiteUpload deploymentId="d1" running />);
    expect(await screen.findByText(/were not uploaded: the upload is larger than 256 MB/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/2 files uploaded/)).toBeInTheDocument();
  });

  it('shows nothing when nothing waits', () => {
    const { container } = render(<PendingSiteUpload deploymentId="d1" running />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('FolderUploadButtons (the Files tab)', () => {
  it('asks once on one line, not clearing unless ticked, then uploads into the folder shown', async () => {
    uploadArchive.mockResolvedValue({ files: 2, dirs: 1, bytes: 17 });
    const onUploaded = vi.fn();
    render(<FolderUploadButtons deploymentId="d1" dir="/app/public" onUploaded={onUploaded} onError={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Upload folder' })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('site-zip-input'), { target: { files: [siteZip()] } });
    const line = await screen.findByRole('group', { name: 'Upload a folder' });
    expect(line).toHaveTextContent('my-site — 2 files, 17 B → /app/public');
    expect(screen.getByRole('checkbox', { name: 'Clear this folder first' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('Uploaded 2 files from my-site'));
    expect(uploadArchive.mock.calls[0][1]).toBe('/app/public');
    expect(uploadArchive.mock.calls[0][3]).toBe(false);
  });
});

describe('useWebRoot', () => {
  it('is null for a server not from the catalogue, without asking', () => {
    const { result } = renderHook(() => useWebRoot('minecraft-java'));
    expect(result.current).toBeNull();
    expect(listApps).not.toHaveBeenCalled();
  });

  it('is the catalogue entry\'s web root', async () => {
    listApps.mockResolvedValue([{ id: 'php-site', webRoot: { path: '/app' } }, { id: 'wordpress', webRoot: null }]);
    const php = renderHook(() => useWebRoot('app:php-site'));
    await waitFor(() => expect(php.result.current).toBe('/app'));
    const wp = renderHook(() => useWebRoot('app:wordpress'));
    await act(async () => {});
    await waitFor(() => expect(wp.result.current).toBeNull());
  });
});
