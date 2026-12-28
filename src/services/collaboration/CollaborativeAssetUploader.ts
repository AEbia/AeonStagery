import type {
  CollaborativeAssetFileEntry,
  CollaborativeAssetManifest,
} from '../../api/types/collaboration';
import type { IFileAccess } from '../io/IFileAccess';
import type { ProjectResourceService } from '../io/ProjectResourceService';
import {
  type CollaborativeAssetFileTransferOptions,
  type CollaborativeAssetTransferOptions,
  transferCollaborativeAssetManifest,
  throwIfTransferAborted,
} from './CollaborativeAssetTransfer';

export interface CollaborativeAssetUploadClient {
  uploadAssetFile(
    projectRelativePath: string,
    bytes: Uint8Array,
    options?: CollaborativeAssetFileTransferOptions,
  ): Promise<void>;
}

export interface CollaborativeAssetUploaderOptions {
  fileAccess: IFileAccess;
  projectResources: Pick<ProjectResourceService, 'resolveForRead'>;
  client: CollaborativeAssetUploadClient;
}

const textEncoder = new TextEncoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('crypto.subtle is required to verify collaborative asset uploads');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

export class CollaborativeAssetUploader {
  private readonly fileAccess: IFileAccess;
  private readonly projectResources: Pick<ProjectResourceService, 'resolveForRead'>;
  private readonly client: CollaborativeAssetUploadClient;
  private readonly uploadedFileHashes = new Map<string, string>();

  constructor(options: CollaborativeAssetUploaderOptions) {
    this.fileAccess = options.fileAccess;
    this.projectResources = options.projectResources;
    this.client = options.client;
  }

  async uploadManifest(manifest: CollaborativeAssetManifest, options: CollaborativeAssetTransferOptions = {}): Promise<void> {
    await transferCollaborativeAssetManifest(manifest, {
      direction: 'upload',
      transferFile: (file, transferOptions) => this.uploadFile(file, transferOptions),
    }, options);
  }

  private async uploadFile(file: CollaborativeAssetFileEntry, options?: CollaborativeAssetFileTransferOptions): Promise<void> {
    if (this.uploadedFileHashes.get(file.relativePath) === file.contentHash) return;
    const bytes = await this.readAssetBytes(file.relativePath);
    throwIfTransferAborted(options?.signal);
    await this.assertFileMatchesManifest(file, bytes);
    throwIfTransferAborted(options?.signal);
    if (options) {
      await this.client.uploadAssetFile(file.relativePath, bytes, options);
    } else {
      await this.client.uploadAssetFile(file.relativePath, bytes);
    }
    this.uploadedFileHashes.set(file.relativePath, file.contentHash);
  }

  private async readAssetBytes(projectRelativePath: string): Promise<Uint8Array> {
    const absolutePath = await this.projectResources.resolveForRead(projectRelativePath);
    if (this.fileAccess.readBinaryFile) {
      const { data } = await this.fileAccess.readBinaryFile(absolutePath);
      return new Uint8Array(data);
    }
    const { data } = await this.fileAccess.readFile(absolutePath);
    return textEncoder.encode(data);
  }

  private async assertFileMatchesManifest(file: CollaborativeAssetFileEntry, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength !== file.sizeBytes) {
      throw new Error(
        `Collaborative asset upload mismatch: "${file.relativePath}" has size ${bytes.byteLength}, `
        + `expected ${file.sizeBytes}.`,
      );
    }

    const actualHash = await sha256(bytes);
    if (actualHash !== file.contentHash) {
      throw new Error(
        `Collaborative asset upload mismatch: "${file.relativePath}" has hash ${actualHash}, `
        + `expected ${file.contentHash}.`,
      );
    }
  }
}
