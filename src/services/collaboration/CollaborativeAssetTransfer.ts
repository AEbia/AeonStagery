import type {
  CollaborativeAssetFileEntry,
  CollaborativeAssetManifest,
} from '../../api/types/collaboration';

export interface CollaborativeAssetTransferProgress {
  currentFilePath?: string;
  currentFileBytes: number;
  currentFileSizeBytes: number;
  completedFiles: number;
  totalFiles: number;
  completedBytes: number;
  totalBytes: number;
}

export interface CollaborativeAssetFileTransferProgress {
  loadedBytes: number;
  totalBytes: number;
}

export interface CollaborativeAssetFileTransferOptions {
  signal?: AbortSignal;
  totalBytes?: number;
  onProgress?: (progress: CollaborativeAssetFileTransferProgress) => void;
}

export interface CollaborativeAssetTransferOptions {
  signal?: AbortSignal;
  onProgress?: (progress: CollaborativeAssetTransferProgress) => void;
}

interface CollaborativeAssetFileTransferAdapter {
  readonly direction: 'upload' | 'download';
  transferFile(file: CollaborativeAssetFileEntry, options?: CollaborativeAssetFileTransferOptions): Promise<void>;
}

/** Owns manifest validation and progress accounting, including files reused locally. */
export async function transferCollaborativeAssetManifest(
  manifest: CollaborativeAssetManifest,
  adapter: CollaborativeAssetFileTransferAdapter,
  options: CollaborativeAssetTransferOptions = {},
): Promise<void> {
  const files = collectManifestFiles(manifest, adapter.direction);
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  let completedFiles = 0;
  let completedBytes = 0;
  const emitProgress = (
    currentFilePath?: string,
    currentFileBytes = 0,
    currentFileSizeBytes = 0,
  ): void => {
    options.onProgress?.({
      currentFilePath,
      currentFileBytes,
      currentFileSizeBytes,
      completedFiles,
      totalFiles: files.length,
      completedBytes,
      totalBytes,
    });
  };

  emitProgress();
  for (const file of files) {
    throwIfTransferAborted(options.signal);
    emitProgress(file.relativePath, 0, file.sizeBytes);
    const transferOptions: CollaborativeAssetFileTransferOptions = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress
        ? {
          totalBytes: file.sizeBytes,
          onProgress: (transfer: CollaborativeAssetFileTransferProgress) => {
            emitProgress(file.relativePath, Math.min(file.sizeBytes, transfer.loadedBytes), file.sizeBytes);
          },
        }
        : {}),
    };
    await adapter.transferFile(file, Object.keys(transferOptions).length > 0 ? transferOptions : undefined);
    // Keep file completion separate from aggregate completion for progress consumers.
    emitProgress(file.relativePath, file.sizeBytes, file.sizeBytes);
    completedFiles += 1;
    completedBytes += file.sizeBytes;
    emitProgress(file.relativePath, file.sizeBytes, file.sizeBytes);
  }
}

function collectManifestFiles(
  manifest: CollaborativeAssetManifest,
  direction: CollaborativeAssetFileTransferAdapter['direction'],
): CollaborativeAssetFileEntry[] {
  const files = new Map<string, CollaborativeAssetFileEntry>();
  for (const entry of Object.values(manifest)) {
    for (const file of entry.files) {
      const previous = files.get(file.relativePath);
      if (previous && (previous.contentHash !== file.contentHash || previous.sizeBytes !== file.sizeBytes)) {
        if (direction === 'download') {
          throw new Error(`Collaborative asset manifest has conflicting file metadata: ${file.relativePath}`);
        }
        throw new Error(
          `Collaborative asset path conflict: "${file.relativePath}" is listed with multiple fingerprints `
          + `(${previous.contentHash}/${previous.sizeBytes} bytes and ${file.contentHash}/${file.sizeBytes} bytes). `
          + 'Make the asset paths unique before hosting collaboration.',
        );
      }
      files.set(file.relativePath, file);
    }
  }
  return Array.from(files.values());
}

export function throwIfTransferAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error('已取消协作资源传输');
  error.name = 'AbortError';
  throw error;
}
