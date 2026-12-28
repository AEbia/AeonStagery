import { describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { CollaborativeAssetFileEntry, CollaborativeAssetManifest } from '../api/types/collaboration';
import { CollaborativeAssetDownloader } from '../services/collaboration/CollaborativeAssetDownloader';
import { CollaborativeAssetUploader } from '../services/collaboration/CollaborativeAssetUploader';
import type {
  CollaborativeAssetFileTransferOptions,
  CollaborativeAssetTransferOptions,
  CollaborativeAssetTransferProgress,
} from '../services/collaboration/CollaborativeAssetTransfer';
import type { IFileAccess } from '../services/io/IFileAccess';

function manifestFor(files: CollaborativeAssetFileEntry[]): CollaborativeAssetManifest {
  return Object.fromEntries(files.map((file, index) => [String(index), {
    assetId: `asset:${index}`,
    kind: 'background-image',
    importKind: 'background',
    projectRelativePath: file.relativePath,
    entrypointPath: file.relativePath,
    contentHash: file.contentHash,
    files: [file],
    createdAt: '2026-06-06T00:00:00.000Z',
  }]));
}

async function createTransfer(direction: 'upload' | 'download', reuseFirst = false) {
  const contents = new Map([
    ['background/first.png', new TextEncoder().encode('bg')],
    ['background/second.png', new TextEncoder().encode('scene')],
    ['background/third.png', new TextEncoder().encode('end')],
  ]);
  const files: CollaborativeAssetFileEntry[] = await Promise.all([...contents].map(async ([relativePath, bytes]) => {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return { relativePath, contentHash: `sha256:${hex}`, sizeBytes: bytes.byteLength };
  }));
  const localFiles = new Map<string, Uint8Array>();
  if (direction === 'upload') {
    for (const [path, bytes] of contents) localFiles.set(`project/${path}`, bytes);
  } else if (reuseFirst) {
    localFiles.set(`project/${files[0].relativePath}`, contents.get(files[0].relativePath)!);
  }
  const fileAccess = mock<IFileAccess>({
    readBinaryFile: async (path) => {
      const bytes = localFiles.get(path);
      if (!bytes) throw new Error(`Missing test file: ${path}`);
      return { path, data: new Uint8Array(bytes).buffer };
    },
    writeBinaryFile: async (path, data) => { localFiles.set(path, new Uint8Array(data)); },
    exists: async (path) => localFiles.has(path),
    dirname: async (path) => path.slice(0, path.lastIndexOf('/')),
  });
  const transferFile = vi.fn(async (_path: string, options?: CollaborativeAssetFileTransferOptions) => {
    options?.onProgress?.({ loadedBytes: 3, totalBytes: 100 });
    options?.onProgress?.({ loadedBytes: 100, totalBytes: 100 });
  });
  const uploader = new CollaborativeAssetUploader({
    fileAccess,
    projectResources: { resolveForRead: async (path) => `project/${path}` },
    client: { uploadAssetFile: async (path, _bytes, options) => { await transferFile(path, options); } },
  });
  const downloader = new CollaborativeAssetDownloader({
    fileAccess,
    projectResources: { resolveForProjectWrite: async (path) => `project/${path}` },
    client: {
      downloadAssetFile: async (path, options) => {
        await transferFile(path, options);
        const bytes = contents.get(path);
        if (!bytes) throw new Error(`Missing server file: ${path}`);
        return bytes;
      },
    },
  });
  if (direction === 'upload' && reuseFirst) {
    await uploader.uploadManifest(manifestFor([files[0]]));
    transferFile.mockClear();
  }
  return {
    files,
    transferFile,
    transfer: (manifest: CollaborativeAssetManifest, options?: CollaborativeAssetTransferOptions) => direction === 'upload'
      ? uploader.uploadManifest(manifest, options)
      : downloader.downloadManifest(manifest, options),
  };
}

describe.each(['upload', 'download'] as const)('Collaborative asset %s workflow', (direction) => {
  it('counts shared files once and includes reused files in the ordered progress stream', async () => {
    const { files: [first, second], transfer, transferFile } = await createTransfer(direction, true);
    const progress: CollaborativeAssetTransferProgress[] = [];

    await transfer(manifestFor([first, second, first]), { onProgress: (event) => progress.push(event) });

    expect(transferFile).toHaveBeenCalledTimes(1);
    expect(transferFile).toHaveBeenCalledWith(second.relativePath, expect.objectContaining({ totalBytes: 5 }));
    expect(progress.map((event) => [
      event.currentFilePath,
      event.currentFileBytes,
      event.completedFiles,
      event.completedBytes,
    ])).toEqual([
      [undefined, 0, 0, 0],
      [first.relativePath, 0, 0, 0],
      [first.relativePath, 2, 0, 0],
      [first.relativePath, 2, 1, 2],
      [second.relativePath, 0, 1, 2],
      [second.relativePath, 3, 1, 2],
      [second.relativePath, 5, 1, 2],
      [second.relativePath, 5, 1, 2],
      [second.relativePath, 5, 2, 7],
    ]);
    expect(progress.every((event) => event.totalFiles === 2 && event.totalBytes === 7)).toBe(true);
    expect(progress.slice(1).map((event) => event.currentFileSizeBytes)).toEqual([2, 2, 2, 5, 5, 5, 5, 5]);
  });

  it('stops on failure and reuses previously completed files when the caller retries', async () => {
    const { files, transfer, transferFile } = await createTransfer(direction);
    const failure = new Error('Connection lost');
    transferFile.mockImplementationOnce(async () => undefined).mockRejectedValueOnce(failure);
    const progress: CollaborativeAssetTransferProgress[] = [];
    const manifest = manifestFor(files);

    await expect(transfer(manifest, { onProgress: (event) => progress.push(event) })).rejects.toBe(failure);

    expect(transferFile.mock.calls.map(([path]) => path)).toEqual([files[0].relativePath, files[1].relativePath]);
    expect(progress.at(-1)).toMatchObject({
      currentFilePath: files[1].relativePath,
      currentFileBytes: 0,
      completedFiles: 1,
      completedBytes: 2,
    });

    transferFile.mockClear();
    progress.length = 0;
    await transfer(manifest, { onProgress: (event) => progress.push(event) });

    expect(transferFile.mock.calls.map(([path]) => path)).toEqual([files[1].relativePath, files[2].relativePath]);
    expect(progress.at(-1)).toMatchObject({ completedFiles: 3, completedBytes: 10, totalFiles: 3, totalBytes: 10 });
  });

  it('does not start the next file when cancelled after a completed file', async () => {
    const { files, transfer, transferFile } = await createTransfer(direction);
    const controller = new AbortController();
    const progress: CollaborativeAssetTransferProgress[] = [];

    await expect(transfer(manifestFor(files), {
      signal: controller.signal,
      onProgress: (event) => {
        progress.push(event);
        if (event.completedFiles === 1) controller.abort();
      },
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(transferFile).toHaveBeenCalledTimes(1);
    expect(transferFile).toHaveBeenCalledWith(files[0].relativePath, expect.objectContaining({ signal: controller.signal }));
    expect(progress.at(-1)).toMatchObject({ currentFilePath: files[0].relativePath, completedFiles: 1, completedBytes: 2 });
  });
});
