import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IFileAccess } from '../services/io/IFileAccess';
import { Live2DPerformanceSourceReader } from '../services/live2d/Live2DPerformanceSourceReader';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import {
  buildLegacyUpgradeDraft,
  listLegacyPerformancePackages,
  matchLegacyRoleEntries,
} from '../services/live2d/legacyPerformanceUpgrade';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

const nodeFiles: IFileAccess = {
  readFile: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readAsset: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readBinaryFile: async file => ({ path: file, data: Uint8Array.from(await fs.readFile(file)).buffer }),
  writeFile: async (file, data) => { await fs.writeFile(file, data); },
  writeBinaryFile: async (file, data) => { await fs.writeFile(file, new Uint8Array(data)); },
  replaceFile: (source, target) => fs.rename(source, target),
  ensureDir: async directory => { await fs.mkdir(directory, { recursive: true }); },
  copyFile: (source, target) => fs.copyFile(source, target),
  readDir: async directory => (await fs.readdir(directory, { withFileTypes: true })).map(entry => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
    path: path.join(directory, entry.name),
  })),
  exists: async file => { try { await fs.access(file); return true; } catch { return false; } },
  realpath: file => fs.realpath(file),
  join: async (...parts) => path.join(...parts),
  dirname: async file => path.dirname(file),
  basename: async file => path.basename(file),
  extname: async file => path.extname(file),
  showOpenDialog: async () => null,
  showSaveDialog: async () => null,
};

describe('legacy performance package upgrade', () => {
  it('discovers legacy v1 performanceProfiles packages and upgrades in place without losing unrelated fields', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-perf-upgrade-'));
    roots.push(root);
    const libraryRoot = path.join(root, 'user');
    const pkgDir = path.join(libraryRoot, 'templates', 'band.acting');
    const modelDir = path.join(root, 'model');
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.mkdir(modelDir, { recursive: true });

    await fs.writeFile(
      path.join(modelDir, 'wave.motion3.json'),
      JSON.stringify({
        Version: 3,
        Meta: { Duration: 1.5, Fps: 30 },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1.5, 10] }],
      }),
    );
    await fs.writeFile(
      path.join(modelDir, 'smile.exp3.json'),
      JSON.stringify({
        Type: 'Live2D Expression',
        Parameters: [{ Id: 'ParamAngleX', Value: 1, Blend: 'Add' }],
      }),
    );
    const modelPath = path.join(modelDir, 'anon.model3.json');
    await fs.writeFile(
      modelPath,
      JSON.stringify({
        Version: 3,
        FileReferences: {
          Moc: 'anon.moc3',
          Textures: [],
          Motions: { 'anon/wave': [{ File: 'wave.motion3.json' }] },
          Expressions: [{ Name: 'anon/smile', File: 'smile.exp3.json' }],
        },
      }),
    );

    await fs.writeFile(
      path.join(pkgDir, 'manifest.v2.json'),
      JSON.stringify({
        manifestSchemaVersion: 2,
        template: { id: 'band.acting', name: '乐队动作', version: '1.2.0', compatibility: { sceneSchemaVersion: 5 } },
        characterPresets: [{ id: 'anon', name: '千早爱音' }],
        performanceProfiles: [{
          schemaVersion: 1,
          id: 'band.acting.profile',
          name: '乐队表演说明',
          characters: [{
            id: 'anon',
            motions: [
              { key: 'anon/wave', description: '热情挥手' },
              { key: 'anon/missing', description: '旧条目' },
            ],
            expressions: [{ key: 'anon/smile', description: '开心微笑' }],
          }],
        }],
      }),
    );

    const catalog = new TemplatePackageCatalog();
    const discovery = new TemplatePackageDiscovery(nodeFiles);
    catalog.setRefreshHandler(async () => {
      const result = await discovery.discoverFromLibraryRoots({ libraryRoots: [libraryRoot] });
      catalog.setPackages(result.packages);
    });
    await catalog.refresh();

    const legacyPackages = listLegacyPerformancePackages(catalog.getPackages());
    expect(legacyPackages).toHaveLength(1);
    const legacy = legacyPackages[0];
    expect(legacy.id).toBe('band.acting');
    expect(legacy.roles[0].defaultName).toBe('千早爱音');
    expect(legacy.totalEntries).toBe(3);

    const resolve = async (reference: string) => reference;
    const readResult = await new Live2DPerformanceSourceReader(nodeFiles, resolve).read(modelPath);
    const matched = matchLegacyRoleEntries(legacy.roles[0], readResult);
    expect(matched.matched.map(item => item.legacy.key)).toEqual(['anon/wave', 'anon/smile']);
    expect(matched.unmatched.map(item => item.key)).toEqual(['anon/missing']);

    const draft = buildLegacyUpgradeDraft({
      pkg: legacy,
      name: '乐队动作',
      roles: [{
        roleName: legacy.roles[0].defaultName,
        model: modelPath,
        selections: matched.matched.map(item => ({ source: item.source, description: item.legacy.description })),
      }],
    });

    const service = new PerformancePackageService(nodeFiles, {
      getProjectRoot: () => null,
      getLibraryRoot: async () => libraryRoot,
      resolveForRead: resolve,
      catalog,
    });
    const upgraded = await service.upgradeLegacyPackage({
      draft,
      sourceRoot: legacy.packageRoot,
      scope: legacy.scope,
    });

    expect(upgraded.template.id).toBe('band.acting');
    expect(upgraded.template.version).toBe('1.2.1');
    expect(upgraded.performanceProfiles).toBeUndefined();
    expect(upgraded.characterPresets).toMatchObject([{ id: 'anon', name: '千早爱音' }]);
    expect(upgraded.performanceResources?.roles).toEqual([{ name: '千早爱音' }]);
    expect(upgraded.performanceResources?.entries).toHaveLength(2);
    expect(upgraded.performanceResources?.entries.map(item => ({
      kind: item.kind,
      sourceKey: item.sourceKey,
      owner: item.owner,
      description: item.description,
    }))).toEqual([
      { kind: 'motion', sourceKey: 'anon/wave', owner: '千早爱音', description: '热情挥手' },
      { kind: 'expression', sourceKey: 'anon/smile', owner: '千早爱音', description: '开心微笑' },
    ]);

    expect(listLegacyPerformancePackages(catalog.getPackages())).toEqual([]);
    const session = await service.createReadSession();
    expect(session.packages?.map(item => item.id)).toContain('band.acting');
  });

  it('adopts upgraded project-scoped legacy packages so they remain active and selectable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-perf-project-'));
    roots.push(root);
    const projectRoot = path.join(root, 'project');
    const pkgDir = path.join(projectRoot, 'templates', 'proj.acting');
    const modelDir = path.join(root, 'model');
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.mkdir(modelDir, { recursive: true });

    await fs.writeFile(
      path.join(modelDir, 'wave.motion3.json'),
      JSON.stringify({
        Version: 3,
        Meta: { Duration: 1.5, Fps: 30 },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1.5, 10] }],
      }),
    );
    const modelPath = path.join(modelDir, 'hero.model3.json');
    await fs.writeFile(
      modelPath,
      JSON.stringify({
        Version: 3,
        FileReferences: {
          Moc: 'hero.moc3',
          Textures: [],
          Motions: { 'hero/wave': [{ File: 'wave.motion3.json' }] },
        },
      }),
    );
    await fs.writeFile(
      path.join(pkgDir, 'manifest.v2.json'),
      JSON.stringify({
        manifestSchemaVersion: 2,
        template: { id: 'proj.acting', name: '项目旧动作', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
        performanceProfiles: [{
          schemaVersion: 1,
          id: 'proj.acting.profile',
          name: '项目表演说明',
          characters: [{ id: 'hero', motions: [{ key: 'hero/wave', description: '挥手' }] }],
        }],
      }),
    );

    const catalog = new TemplatePackageCatalog();
    const discovery = new TemplatePackageDiscovery(nodeFiles);
    catalog.setRefreshHandler(async () => {
      const result = await discovery.discoverFromLibraryRoots({ libraryRoots: [projectRoot], projectRoot });
      catalog.setPackages(result.packages);
    });
    await catalog.refresh();

    const [legacy] = listLegacyPerformancePackages(catalog.getPackages());
    expect(legacy?.scope).toBe('project');

    const resolve = async (reference: string) => reference;
    const readResult = await new Live2DPerformanceSourceReader(nodeFiles, resolve).read(modelPath);
    const matched = matchLegacyRoleEntries(legacy.roles[0], readResult);
    const draft = buildLegacyUpgradeDraft({
      pkg: legacy,
      name: legacy.name,
      roles: [{
        roleName: legacy.roles[0].defaultName,
        model: modelPath,
        selections: matched.matched.map(item => ({ source: item.source, description: item.legacy.description })),
      }],
    });

    const service = new PerformancePackageService(nodeFiles, {
      getProjectRoot: () => projectRoot,
      resolveForRead: resolve,
      catalog,
    });
    await service.upgradeLegacyPackage({
      draft,
      sourceRoot: legacy.packageRoot,
      scope: legacy.scope,
      expectedVersion: legacy.version,
    });

    expect(listLegacyPerformancePackages(catalog.getPackages())).toEqual([]);
    const session = await service.createReadSession();
    expect(session.packages?.map(item => item.id)).toContain('proj.acting');
    expect(session.state.packages.map(item => item.id)).toContain('proj.acting');
  });

  it('suppresses legacy duplicates when the same id is already upgraded in an equal or higher scope', async () => {
    const legacyManifest = (id: string) => ({
      manifestSchemaVersion: 2 as const,
      template: { id, name: id, version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      performanceProfiles: [{
        schemaVersion: 1 as const,
        id: `${id}.profile`,
        name: id,
        characters: [{ id: 'hero', motions: [{ key: 'hero/wave' }] }],
      }],
    });
    const upgradedManifest = (id: string) => ({
      manifestSchemaVersion: 2 as const,
      template: { id, name: id, version: '1.0.1', compatibility: { sceneSchemaVersion: 5 } },
      performanceResources: { schemaVersion: 1 as const, roles: [], entries: [] },
    });

    expect(listLegacyPerformancePackages([
      { manifest: legacyManifest('same'), source: { scope: 'user', packageRoot: '/u/same' } },
      { manifest: upgradedManifest('same'), source: { scope: 'project', packageRoot: '/p/same' } },
    ])).toEqual([]);

    expect(listLegacyPerformancePackages([
      { manifest: upgradedManifest('proj-legacy'), source: { scope: 'user', packageRoot: '/u/proj-legacy' } },
      { manifest: legacyManifest('proj-legacy'), source: { scope: 'project', packageRoot: '/p/proj-legacy' } },
    ]).map(item => item.scope)).toEqual(['project']);
  });

  it('rejects stale version upgrades and avoids writing orphan resource blobs on failure', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-perf-atomic-'));
    roots.push(root);
    const libraryRoot = path.join(root, 'user');
    const pkgDir = path.join(libraryRoot, 'templates', 'atomic.acting');
    const modelDir = path.join(root, 'model');
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.mkdir(modelDir, { recursive: true });

    const motionContent = JSON.stringify({
      Version: 3,
      Meta: { Duration: 1.5, Fps: 30 },
      Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1.5, 10] }],
    });
    await fs.writeFile(path.join(modelDir, 'ok.motion3.json'), motionContent);
    const modelPath = path.join(modelDir, 'hero.model3.json');
    await fs.writeFile(
      modelPath,
      JSON.stringify({
        Version: 3,
        FileReferences: {
          Moc: 'hero.moc3',
          Textures: [],
          Motions: {
            'hero/ok': [{ File: 'ok.motion3.json' }],
            'hero/bad': [{ File: 'missing.motion3.json' }],
          },
        },
      }),
    );
    const manifestPath = path.join(pkgDir, 'manifest.v2.json');
    const originalManifest = JSON.stringify({
      manifestSchemaVersion: 2,
      template: { id: 'atomic.acting', name: '原子升级', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      performanceProfiles: [{
        schemaVersion: 1,
        id: 'atomic.acting.profile',
        name: '原子升级',
        characters: [{ id: 'hero', motions: [{ key: 'hero/ok' }, { key: 'hero/bad' }] }],
      }],
    });
    await fs.writeFile(manifestPath, originalManifest);

    const resolve = async (reference: string) => reference;
    const readResult = await new Live2DPerformanceSourceReader(nodeFiles, resolve).read(modelPath);
    const service = new PerformancePackageService(nodeFiles, {
      getProjectRoot: () => null,
      getLibraryRoot: async () => libraryRoot,
      resolveForRead: resolve,
    });
    const draft = buildLegacyUpgradeDraft({
      pkg: {
        id: 'atomic.acting',
        name: '原子升级',
        version: '1.0.0',
        scope: 'user',
        packageRoot: pkgDir,
        manifestPath,
        roles: [{ id: 'hero', defaultName: 'hero', entries: [{ kind: 'motion', key: 'hero/ok' }, { kind: 'motion', key: 'hero/bad' }] }],
        totalEntries: 2,
      },
      name: '原子升级',
      roles: [{
        roleName: 'hero',
        model: modelPath,
        selections: readResult.entries.map(source => ({ source })),
      }],
    });

    await expect(service.upgradeLegacyPackage({
      draft,
      sourceRoot: pkgDir,
      scope: 'user',
      expectedVersion: '0.9.0',
    })).rejects.toThrow();

    await expect(service.upgradeLegacyPackage({
      draft,
      sourceRoot: pkgDir,
      scope: 'user',
      expectedVersion: '1.0.0',
    })).rejects.toThrow();

    expect(await fs.readFile(manifestPath, 'utf8')).toBe(originalManifest);
    expect(await fs.readdir(pkgDir)).toEqual(['manifest.v2.json']);
  });
});
