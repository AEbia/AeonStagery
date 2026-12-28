/** @vitest-environment jsdom */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BootstrapContext } from '../engine/Bootstrapper';
import { DEFAULT_PROJECT_ASSET_ROOTS, type ProjectState } from '../api/types/project';
import type { CurrentSceneDocument } from '../api/types/semantic-scene';
import type { TemplatePackageDeleteResult } from '../api/types/template-package-import';
import type { IFileAccess } from '../services/io/IFileAccess';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';
import { useAppProjectWorkspace } from '../ui/hooks/useAppProjectWorkspace';
import { createFixturePackageFromModel } from './helpers/performancePackageFixture';

vi.mock('../ui/SettingsStore', () => ({
  useSettings: () => ({ settings: { externalLibraryMounts: [], hasCompletedExternalLibraryOnboarding: true }, setSetting: vi.fn() }),
  createExternalLibraryMount: vi.fn(), hasExternalLibraryMountPath: vi.fn(), rebindExternalLibraryMount: vi.fn(), renameRecentProject: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ showToast: vi.fn() }));

const roots: string[] = [];
afterEach(async () => {
  cleanup(); vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
const files: IFileAccess = {
  readFile: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readAsset: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  writeFile: (file, data) => fs.writeFile(file, data),
  replaceFile: (source, target) => fs.rename(source, target),
  ensureDir: async directory => { await fs.mkdir(directory, { recursive: true }); },
  copyFile: (source, target) => fs.copyFile(source, target),
  readDir: async directory => (await fs.readdir(directory, { withFileTypes: true })).map(entry => ({ name: entry.name, isDirectory: entry.isDirectory(), path: path.join(directory, entry.name) })),
  exists: async file => fs.access(file).then(() => true, () => false),
  realpath: file => fs.realpath(file), join: async (...parts) => path.join(...parts),
  dirname: async file => path.dirname(file), basename: async file => path.basename(file), extname: async file => path.extname(file),
  showOpenDialog: async () => null, showSaveDialog: async () => null,
};

async function fixture(deleteResult: TemplatePackageDeleteResult = { success: true, id: 'acting' }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'home-performance-delete-')); roots.push(root);
  const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  const libraryRoot = path.join(root, 'library'); await fs.mkdir(libraryRoot);
  const destination = path.join(libraryRoot, 'templates', 'acting');
  const templates = new TemplatePackageCatalog();
  const discovery = new TemplatePackageDiscovery(files);
  templates.setRefreshHandler(async () => {
    templates.setPackages((await discovery.discoverFromLibraryRoots({ libraryRoots: [libraryRoot, projectRoot], projectRoot })).packages);
  });
  const packages = new PerformancePackageService(files, {
    getProjectRoot: () => projectRoot, resolveForRead: async reference => path.join(projectRoot, reference), catalog: templates,
  });
  await fs.writeFile(path.join(projectRoot, 'wave.motion3.json'), JSON.stringify({ Version: 3, Meta: { Duration: 2, Fps: 30 },
    Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 2, 10] }] }));
  await fs.writeFile(path.join(projectRoot, 'source.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Motions: { 'alice/wave': [{ File: 'wave.motion3.json' }] } } }));
  await fs.writeFile(path.join(projectRoot, 'public.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Motions: { wave: [{ File: 'wave.motion3.json' }] } } }));
  await fs.writeFile(path.join(projectRoot, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: {} }));
  const resolveForRead = async (reference: string) => path.join(projectRoot, reference);
  await createFixturePackageFromModel(files, resolveForRead, { model: 'source.model3.json', destination, id: 'acting', name: 'Acting', version: '1.0.0' });
  await packages.adopt(destination);
  await templates.refresh();
  const project: ProjectState = { rootPath: projectRoot, projectFilePath: path.join(projectRoot, 'project.json'), metadata: {
    projectId: 'test', name: 'Test', projectVersion: 2, createdAt: '', updatedAt: '', defaultSceneId: 'main', scenes: [], assetRoots: DEFAULT_PROJECT_ASSET_ROOTS,
  } };
  const document: CurrentSceneDocument = { schemaVersion: 5, sceneId: 'main', meta: { title: 'Main', characters: [{ id: 'hero', name: 'Hero', model: 'target.model3.json' }] }, statements: [] };
  const deletePackage = vi.fn(async () => {
    if (deleteResult.success) await fs.rm(destination, { recursive: true });
    return deleteResult;
  });
  vi.stubGlobal('aeonStageryAPI', { templates: { deletePackage } });
  const context = { services: {
    fileAccess: files, templatePackages: templates, performancePackages: packages,
    projectWorkspace: { getCurrentProject: () => project, subscribe: () => () => {} },
    semanticAuthoring: { getDocumentSnapshot: () => document },
  } } as unknown as BootstrapContext;
  const hook = renderHook(() => useAppProjectWorkspace(context, true));
  const summary = templates.getSummaries().find(item => item.id === 'acting')!;
  return { ...hook, project, document, packages, deletePackage, summary, destination };
}

describe('home performance package deletion', () => {
  it('removes an adopted package from both the home catalog and the persisted settings read session', async () => {
    const f = await fixture();
    const before = await f.packages.createReadSession();
    expect(before.state.packages.map(item => item.id)).toEqual(['acting']);
    expect(await f.packages.listForModel('target.model3.json')).toHaveLength(1);
    await act(async () => { await f.result.current.handleDeleteTemplatePackage(f.summary); });
    expect(f.result.current.templatePackages.some(item => item.id === 'acting')).toBe(false);
    expect((await f.packages.createReadSession()).state.packages).toEqual([]);
    expect((await f.packages.createReadSession()).manifests).toEqual([]);
    expect(await f.packages.listForModel('target.model3.json')).toEqual([]);
    expect(await files.exists(path.join(f.project.rootPath, before.state.packages[0].manifest))).toBe(true);
  });

  it.each<TemplatePackageDeleteResult>([{ success: false, canceled: true }, { success: false, error: 'Directory is busy' }])(
    'keeps the adopted package when native deletion does not succeed: %j', async result => {
      const f = await fixture(result);
      const before = await f.packages.readState();
      const changed = vi.fn();
      const unsubscribe = f.packages.subscribe(changed);
      await act(async () => {
        if ('error' in result) await expect(f.result.current.handleDeleteTemplatePackage(f.summary)).rejects.toThrow();
        else await f.result.current.handleDeleteTemplatePackage(f.summary);
      });
      expect(await f.packages.readState()).toEqual(before);
      expect(changed).not.toHaveBeenCalled();
      expect(f.result.current.templatePackages.some(item => item.id === 'acting')).toBe(true);
      expect(await files.exists(f.destination)).toBe(true);
      unsubscribe();
    },
  );

  it.each(['active', 'saved'] as const)('blocks deletion before touching files when the %s scene uses the adopted package', async source => {
    const f = await fixture();
    const usedDocument: CurrentSceneDocument = { ...f.document, sceneId: 'used', statements: [
      { id: 'wave', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: { kind: 'resource', key: 'acting@alice:wave' } } },
    ] };
    if (source === 'active') f.document.statements = usedDocument.statements;
    else {
      f.project.metadata.scenes.push({ id: 'used', name: 'Used', path: 'used.scene.json' });
      await fs.writeFile(path.join(f.project.rootPath, 'used.scene.json'), JSON.stringify(usedDocument));
    }
    const before = await f.packages.readState();
    await act(async () => { await expect(f.result.current.handleDeleteTemplatePackage(f.summary)).rejects.toThrow(); });
    expect(f.deletePackage).not.toHaveBeenCalled();
    expect(await files.exists(f.destination)).toBe(true);
    expect(await f.packages.readState()).toEqual(before);
  });

  it('retains unrelated adopted packages and model ownership', async () => {
    const f = await fixture();
    const other = path.join(f.project.rootPath, 'other');
    await createFixturePackageFromModel(files, async reference => path.join(f.project.rootPath, reference), { model: 'public.model3.json', destination: other, id: 'other', name: 'Other', version: '1.0.0' });
    await f.packages.adopt(other);
    await f.packages.bindModelOwner('target.model3.json', 'alice');
    const before = await f.packages.readState();
    await act(async () => { await f.result.current.handleDeleteTemplatePackage(f.summary); });
    const after = await f.packages.readState();
    expect(after.packages).toEqual(before.packages.filter(item => item.id === 'other'));
    expect(after.modelOwners).toEqual(before.modelOwners);
  });
});
