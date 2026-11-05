import { createLoadedTemplatePackage } from '../services/template-package/TemplatePackageLoader';
import { createPerformanceProfileProviderFromTemplatePackages } from '../services/template-package/TemplatePerformanceProfileProvider';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectTemplatePackageArchive,
  installTemplatePackageArchive,
  TemplatePackageAlreadyInstalledError,
  validateTemplateArchiveEntryPath,
} from '../../electron/template-package-import';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('template package ZIP import', () => {
  it('installs into the app-owned templates directory and requires confirmation before replacement', async () => {
    const root = await makeTemporaryRoot();
    const archivePath = path.join(root, 'template.zip');
    await writeStoredZip(archivePath, {
      'Aeonstagery-Test-Template/manifest.v2.json': JSON.stringify(makeManifest('1.0.0')),
      'Aeonstagery-Test-Template/assets/example.txt': 'first version',
    });

    const firstInspection = await inspectTemplatePackageArchive(archivePath);
    const installed = await installTemplatePackageArchive(firstInspection, root, false);

    expect(installed).toMatchObject({
      id: 'aeonstagery.test-template',
      name: 'Test Template',
      version: '1.0.0',
      replaced: false,
    });
    expect(await readFile(path.join(
      root,
      'templates',
      'aeonstagery.test-template',
      'assets',
      'example.txt',
    ), 'utf8')).toBe('first version');

    const conflictInspection = await inspectTemplatePackageArchive(archivePath);
    await expect(installTemplatePackageArchive(conflictInspection, root, false))
      .rejects.toBeInstanceOf(TemplatePackageAlreadyInstalledError);

    await writeStoredZip(archivePath, {
      'manifest.v2.json': JSON.stringify(makeManifest('1.1.0')),
      'assets/example.txt': 'replacement version',
    });
    const replacementInspection = await inspectTemplatePackageArchive(archivePath);
    const replaced = await installTemplatePackageArchive(replacementInspection, root, true);

    expect(replaced).toMatchObject({ version: '1.1.0', replaced: true });
    expect(await readFile(path.join(
      root,
      'templates',
      'aeonstagery.test-template',
      'assets',
      'example.txt',
    ), 'utf8')).toBe('replacement version');
  });

  it('imports and adopts a profile-only exact annotation package without requiring its described resources', async () => {
    const root = await makeTemporaryRoot();
    const archivePath = path.join(root, 'annotations.zip');
    const annotationDocument = { schemaVersion: 1, id: 'exact', name: 'Exact', futureDocument: { keep: true }, annotations: [
      { id: 'wave', kind: 'motion', resource: { kind: 'modelEntry', model: 'assets/models/hero.model3.json', key: 'sdk/wave', futureResource: 'preserved' }, description: 'Imported wave', futureAnnotation: ['keep'] },
      { id: 'file', kind: 'motion', resource: { kind: 'externalFile', file: 'assets/not-installed.motion3.json' }, description: 'Missing file draft' },
    ] };
    await writeStoredZip(archivePath, { 'manifest.v2.json': JSON.stringify({ ...makeManifest('1.0.0'), performanceAnnotations: [annotationDocument] }) });
    const inspection = await inspectTemplatePackageArchive(archivePath);
    await installTemplatePackageArchive(inspection, root, false);
    const packageRoot = path.join(root, 'templates', 'aeonstagery.test-template');
    const loaded = createLoadedTemplatePackage(JSON.parse(await readFile(path.join(packageRoot, 'manifest.v2.json'), 'utf8')), { scope: 'user', packageRoot });
    expect(loaded.manifest.assets).toBeUndefined();
    expect(loaded.manifest.performanceAnnotations?.[0]).toEqual(annotationDocument);
    const provider = createPerformanceProfileProviderFromTemplatePackages([loaded], ['aeonstagery.test-template']);
    const model = 'assets/models/hero.model3.json';
    const catalog = new Live2DPerformanceCatalog({ readFile: async path => ({ path, data: JSON.stringify({ FileReferences: { Motions: { 'sdk/wave': [{ File: 'wave.motion3.json' }] } } }) }) }, async reference => `/project/${reference}`);
    const snapshot = await catalog.query({
      context: new PerformanceSceneContext({ schemaVersion: 5, sceneId: 'imported', meta: { title: 'Imported', characters: [{ id: 'hero', name: 'Hero', model }] }, statements: [] }),
      locator: { kind: 'insert-statement', statementIndex: 0, time: 0, target: 'hero' }, purpose: 'browse', profileProvider: provider,
    });
    expect(snapshot.entries[0].annotations[0].description).toBe('Imported wave');
    expect(snapshot.unresolvedAnnotations?.map(item => item.annotation.id)).toEqual(['file']);
  });

  it('rejects traversal, absolute, Windows, and NUL archive paths', () => {
    for (const unsafePath of ['../escape.txt', '/absolute.txt', 'C:/absolute.txt', 'folder\\file.txt', 'bad\0name']) {
      expect(() => validateTemplateArchiveEntryPath(unsafePath)).toThrow();
    }
    expect(validateTemplateArchiveEntryPath('Template/assets/file.txt')).toBe('Template/assets/file.txt');
  });

  it('rejects archives containing more than one template manifest', async () => {
    const root = await makeTemporaryRoot();
    const archivePath = path.join(root, 'multiple.zip');
    await writeStoredZip(archivePath, {
      'One/manifest.v2.json': JSON.stringify(makeManifest('1.0.0')),
      'Two/manifest.v2.json': JSON.stringify(makeManifest('1.0.0')),
    });

    await expect(inspectTemplatePackageArchive(archivePath)).rejects.toThrow('必须且只能包含一个');
  });

  it('rejects installation when the manifest references a missing model', async () => {
    const root = await makeTemporaryRoot();
    const archivePath = path.join(root, 'missing-model.zip');
    await writeStoredZip(archivePath, {
      'manifest.v2.json': JSON.stringify({
        ...makeManifest('1.0.0'),
        characterPresets: [{
          id: 'lead',
          name: 'Lead',
          model: 'assets/live2d/lead/model.json',
        }],
      }),
    });

    const inspection = await inspectTemplatePackageArchive(archivePath);
    await expect(installTemplatePackageArchive(inspection, root, false))
      .rejects.toThrow('引用的文件不存在');
  });
});

function makeManifest(version: string) {
  return {
    manifestSchemaVersion: 2,
    template: {
      id: 'aeonstagery.test-template',
      name: 'Test Template',
      version,
      compatibility: { sceneSchemaVersion: 4 },
    },
  };
}

async function makeTemporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aeonstagery-template-import-'));
  temporaryRoots.push(root);
  return root;
}

async function writeStoredZip(archivePath: string, files: Record<string, string>): Promise<void> {
  const archive = new JSZip();
  for (const [fileName, content] of Object.entries(files)) {
    archive.file(fileName, content);
  }
  await writeFile(archivePath, await archive.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
}
