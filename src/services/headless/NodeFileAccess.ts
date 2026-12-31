import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { IFileAccess } from '../io/IFileAccess';

/**
 * Pure Node.js IFileAccess implementation for headless CLI and automation.
 * No Electron or browser runtime dependencies.
 */
export class NodeFileAccess implements IFileAccess {
  async readAsset(relativePath: string): Promise<{ data: string; path: string }> {
    const resolved = path.resolve(relativePath);
    const data = await fs.readFile(resolved, 'utf8');
    return { data, path: resolved };
  }

  async readFile(filePath: string): Promise<{ data: string; path: string }> {
    const data = await fs.readFile(filePath, 'utf8');
    return { data, path: filePath };
  }

  async readBinaryFile(filePath: string): Promise<{ data: ArrayBuffer; path: string }> {
    const buffer = await fs.readFile(filePath);
    const copy = new Uint8Array(buffer.byteLength);
    copy.set(buffer);
    return { data: copy.buffer, path: filePath };
  }

  async showOpenDialog(): Promise<{ data: string; path: string } | null> {
    return null;
  }

  async showSaveDialog(): Promise<string | null> {
    return null;
  }

  async writeFile(filePath: string, data: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, data, 'utf8');
  }

  async replaceFile(temporaryPath: string, destinationPath: string): Promise<void> {
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.rename(temporaryPath, destinationPath);
  }

  async writeBinaryFile(filePath: string, data: ArrayBuffer): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, new Uint8Array(data));
  }

  async ensureDir(dirPath: string): Promise<void> {
    await fs.mkdir(dirPath, { recursive: true });
  }

  async copyFile(sourcePath: string, destPath: string): Promise<void> {
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.copyFile(sourcePath, destPath);
  }

  async removeFile(filePath: string): Promise<void> {
    await fs.rm(filePath, { force: true });
  }

  async readDir(dirPath: string): Promise<Array<{ name: string; isDirectory: boolean; path: string }>> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      path: path.join(dirPath, entry.name),
    }));
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await fs.lstat(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async stat(filePath: string): Promise<{
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
    sizeBytes: number;
    mtimeMs: number;
  } | null> {
    try {
      const info = await fs.lstat(filePath);
      return {
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
        isSymbolicLink: info.isSymbolicLink(),
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  async realpath(filePath: string): Promise<string> {
    return fs.realpath(filePath);
  }

  async join(...parts: string[]): Promise<string> {
    return path.join(...parts);
  }

  async dirname(filePath: string): Promise<string> {
    return path.dirname(filePath);
  }

  async basename(filePath: string): Promise<string> {
    return path.basename(filePath);
  }

  async extname(filePath: string): Promise<string> {
    return path.extname(filePath);
  }
}

export async function writeJsonFileAtomic(targetPath: string, payload: unknown): Promise<string> {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await fs.writeFile(tempPath, serialized, 'utf8');
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return serialized;
}
