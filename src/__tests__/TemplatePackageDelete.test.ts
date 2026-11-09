import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TemplatePackageDeleteRequest, TemplatePackageDeleteResult } from '../api/types/template-package-import';
import { inspectTemplatePackageForDeletion } from '../../electron/template-package-delete';
import { registerTemplateHandlers } from '../../electron/ipc/templates';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [] as string[] })),
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  trashItem: vi.fn(async (_directory: string) => {}),
}));

vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd() },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showOpenDialog: electron.showOpenDialog, showMessageBox: electron.showMessageBox },
  ipcMain: { handle: (channel: string, handler: unknown) => electron.handlers.set(channel, handler) },
  shell: { trashItem: electron.trashItem },
}));

let root: string;
const mainFrame = {};
const webContents = { mainFrame };
const mainWindow = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
const mainEvent = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'aeon-template-delete-'));
  electron.handlers.clear();
  electron.showOpenDialog.mockReset().mockResolvedValue({ canceled: false, filePaths: [] });
  electron.showMessageBox.mockReset().mockResolvedValue({ response: 0 });
  electron.trashItem.mockReset().mockImplementation(async (directory) => { await rm(directory, { recursive: true }); });
  registerTemplateHandlers({
    mainWindow,
    agentWindow: null,
    workspaceToolsWindow: null,
    createAgentWindow: () => mainWindow,
    createWorkspaceToolsWindow: () => mainWindow,
  });
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function makePackage(directory = path.join(root, 'templates', 'webgal')) {
  await mkdir(path.join(directory, 'assets'), { recursive: true });
  await writeFile(path.join(directory, 'manifest.v2.json'), JSON.stringify({
    manifestSchemaVersion: 2,
    template: { id: 'webgal.subtitle', name: 'WebGAL Subtitle', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
    dialogueStyles: [{ id: 'subtitle', name: 'Subtitle', renderer: 'glass' }],
  }));
  await writeFile(path.join(directory, 'assets', 'subtitle.svg'), '<svg/>');
  return { id: 'webgal.subtitle', packageRoot: directory };
}

async function makePerformancePackage(directory: string) {
  await mkdir(path.join(directory, 'resources'), { recursive: true });
  await writeFile(path.join(directory, 'manifest.v2.json'), JSON.stringify({
    manifestSchemaVersion: 2,
    template: { id: 'acting', name: 'Acting', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
    performanceResources: { schemaVersion: 1, entries: [{
      id: 'wave', kind: 'motion', name: 'wave', sourceKey: 'actor/wave', owner: 'actor',
      files: [{ file: 'resources/wave.motion3.json', format: 'cubism3-motion', parameterIds: ['ParamAngleX'], durationSeconds: 2 }],
    }] },
  }));
  await writeFile(path.join(directory, 'resources', 'wave.motion3.json'), JSON.stringify({
    Version: 3, Meta: { Duration: 2, Fps: 30 },
    Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 2, 10] }],
  }));
  return { id: 'acting', packageRoot: directory };
}

const discovery = new TemplatePackageDiscovery({
  readFile: async file => ({ path: file, data: await readFile(file, 'utf8') }),
  readDir: async directory => (await readdir(directory, { withFileTypes: true })).map(entry => ({
    name: entry.name, isDirectory: entry.isDirectory(), path: path.join(directory, entry.name),
  })),
  exists: async file => { try { await access(file); return true; } catch { return false; } },
  join: async (...parts) => path.join(...parts),
  dirname: async file => path.dirname(file),
});

function deletePackage(request: TemplatePackageDeleteRequest, event = mainEvent) {
  const handler = electron.handlers.get('templates:deletePackage') as (
    event: IpcMainInvokeEvent, request: TemplatePackageDeleteRequest,
  ) => Promise<TemplatePackageDeleteResult>;
  return handler(event, request);
}

describe('template package deletion', () => {
  it.each(['package', 'collection', 'library', 'template-root', 'overlap'] as const)('discovers and deletes a performance package from a %s root including its motion files', async (layout) => {
    const collection = path.join(root, layout === 'package' || layout === 'collection' ? 'collected-motions' : 'templates');
    const request = await makePerformancePackage(path.join(collection, 'acting'));
    const neighbor = await makePackage(path.join(root, 'other', 'templates', 'neighbor'));
    const libraryRoots = layout === 'package' ? [request.packageRoot]
      : layout === 'library' ? [root]
        : layout === 'overlap' ? [root, collection, request.packageRoot] : [collection];
    const before = await discovery.discoverFromLibraryRoots({ libraryRoots });
    expect(before.issues).toEqual([]);
    expect(before.packages.map(pkg => pkg.source.packageRoot)).toEqual([request.packageRoot]);

    expect(await deletePackage(request)).toEqual({ success: true, id: request.id });
    await expect(access(request.packageRoot)).rejects.toThrow();
    await expect(readFile(path.join(request.packageRoot, 'resources', 'wave.motion3.json'))).rejects.toThrow();
    expect(await readFile(path.join(neighbor.packageRoot, 'assets', 'subtitle.svg'), 'utf8')).toBe('<svg/>');
    expect((await discovery.discoverFromLibraryRoots({ libraryRoots })).packages).toEqual([]);
  });

  it('does not treat adopted project generations or model dependencies as installed packages', async () => {
    const project = path.join(root, 'project');
    await makePerformancePackage(path.join(project, 'template', 'performance-packages', 'acting', '1.0.0-generation'));
    await makePerformancePackage(path.join(project, 'figure', 'actor', 'dependencies'));
    const found = await discovery.discoverFromLibraryRoots({ libraryRoots: [project], projectRoot: project });
    expect(found).toEqual({ packages: [], issues: [] });
  });

  it('protects custom performance packages on cancellation, identity mismatch, and builtin paths', async () => {
    const request = await makePerformancePackage(path.join(root, 'collected-motions', 'acting'));
    await expect(inspectTemplatePackageForDeletion(request, [root])).rejects.toThrow('内置');
    await expect(inspectTemplatePackageForDeletion({ ...request, id: 'changed' }, [])).rejects.toThrow('发生变化');
    electron.showMessageBox.mockResolvedValue({ response: 1 });
    expect(await deletePackage(request)).toEqual({ success: false, canceled: true });
    expect(electron.trashItem).not.toHaveBeenCalled();
    await expect(access(path.join(request.packageRoot, 'resources', 'wave.motion3.json'))).resolves.toBeUndefined();
  });

  it('rejects deleting a performance package containing another package in a nested directory', async () => {
    const request = await makePerformancePackage(path.join(root, 'collected-motions', 'acting'));
    await makePerformancePackage(path.join(request.packageRoot, 'nested', 'acting', '1.0.0-generation'));
    expect(await deletePackage(request)).toMatchObject({ success: false, error: expect.stringContaining('包含其他模板包') });
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(electron.trashItem).not.toHaveBeenCalled();
  });

  it('confirms deletion directly without a directory picker and removes the whole WebGAL package including subtitle assets', async () => {
    const request = await makePackage();
    const neighbor = await makePackage(path.join(root, 'templates', 'neighbor'));
    const result = await deletePackage(request);
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, id: request.id });
    expect(electron.showMessageBox).toHaveBeenCalledWith(mainWindow, expect.objectContaining({
      title: '删除模板包？',
      message: '删除「WebGAL Subtitle」？',
      detail: expect.stringContaining(request.packageRoot),
      defaultId: 1,
      cancelId: 1,
    }));
    expect(electron.trashItem).toHaveBeenCalledWith(request.packageRoot);
    await expect(readFile(path.join(request.packageRoot, 'manifest.v2.json'))).rejects.toThrow();
    expect(await readFile(path.join(neighbor.packageRoot, 'assets', 'subtitle.svg'), 'utf8')).toBe('<svg/>');
  });

  it('keeps the package and subtitles when confirmation is canceled', async () => {
    const request = await makePackage();
    electron.showMessageBox.mockResolvedValue({ response: 1 });
    expect(await deletePackage(request)).toEqual({ success: false, canceled: true });
    expect(electron.trashItem).not.toHaveBeenCalled();
    expect(await readFile(path.join(request.packageRoot, 'assets', 'subtitle.svg'), 'utf8')).toBe('<svg/>');
  });

  it('reports trash failures and leaves the package intact', async () => {
    const request = await makePackage();
    electron.trashItem.mockRejectedValue(new Error('目录被占用'));
    expect(await deletePackage(request)).toEqual({ success: false, error: '目录被占用' });
    expect(await readFile(path.join(request.packageRoot, 'assets', 'subtitle.svg'), 'utf8')).toBe('<svg/>');
  });

  it('rejects requests from other frames before confirmation', async () => {
    const request = await makePackage();
    const result = await deletePackage(request, { ...mainEvent, senderFrame: {} } as IpcMainInvokeEvent);
    expect(result.success).toBe(false);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(electron.trashItem).not.toHaveBeenCalled();
  });

  it('rejects protected builtin paths, mismatched identities, and non-template directories', async () => {
    const request = await makePackage();
    await expect(inspectTemplatePackageForDeletion(request, [root])).rejects.toThrow('内置');
    await expect(inspectTemplatePackageForDeletion({ ...request, id: 'another' }, [])).rejects.toThrow('发生变化');
    const other = await makePackage(path.join(root, 'project'));
    await expect(inspectTemplatePackageForDeletion(other, [])).rejects.toThrow('template 或 templates');
  });

  it('rejects package symlinks and a template root containing another package', async () => {
    const request = await makePackage();
    const linked = path.join(root, 'templates', 'linked');
    await symlink(request.packageRoot, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(inspectTemplatePackageForDeletion({ ...request, packageRoot: linked }, [])).rejects.toThrow('符号链接');
    const parent = await makePackage(path.join(root, 'templates'));
    await expect(inspectTemplatePackageForDeletion(parent, [])).rejects.toThrow('包含其他模板包');
  });

  it('rechecks package identity after confirmation', async () => {
    const request = await makePackage();
    electron.showMessageBox.mockImplementationOnce(async () => {
      await writeFile(path.join(request.packageRoot, 'manifest.v2.json'), JSON.stringify({
        manifestSchemaVersion: 2, template: { id: 'changed', name: 'Changed', version: '2.0.0', compatibility: { sceneSchemaVersion: 5 } },
      }));
      return { response: 0 };
    });
    expect(await deletePackage(request)).toMatchObject({ success: false, error: expect.stringContaining('发生变化') });
    expect(electron.trashItem).not.toHaveBeenCalled();
  });
});
