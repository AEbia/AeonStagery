// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { IFileAccess } from '../services/io/IFileAccess';
import { discoverExternalPerformanceFiles } from '../services/live2d/ExternalPerformanceFiles';
import { createModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { createLoadedTemplatePackage, createTemplatePackageView } from '../services/template-package/TemplatePackageLoader';
import { createPerformanceProfileProviderFromTemplatePackages } from '../services/template-package/TemplatePerformanceProfileProvider';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import {
  CompatiblePerformanceAnnotationSession,
  parsePerformanceAnnotationDocument,
  performanceAnnotationCompatibilityAdapter,
  type PerformanceAnnotationDocument,
} from '../services/live2d/PerformanceAnnotations';

const model = JSON.stringify({ FileReferences: { Motions: { 'sdk/wave': [{ File: 'wave.motion3.json' }] } } });
const baseDocument: PerformanceAnnotationDocument = {
  schemaVersion: 1,
  id: 'exact',
  name: 'Exact',
  annotations: [{
    id: 'wave',
    kind: 'motion',
    resource: { kind: 'modelEntry', model: 'default.model3.json', key: 'sdk/wave' },
    description: 'Wave',
    resourceNamespace: 'resources',
  }],
};

function memory() {
  const files = new Map<string, string>([
    ['/project/default.model3.json', model],
    ['/project/outfit.model3.json', model],
    ['/project/wave.motion3.json', JSON.stringify({ Meta: { Duration: 1 }, Curves: [] })],
  ]);
  const readFile = async (path: string) => {
    const data = files.get(path);
    if (data === undefined) throw new Error(`Missing ${path}`);
    return { path, data };
  };
  const fileAccess: IFileAccess = {
    readFile,
    readAsset: readFile,
    showOpenDialog: async () => null,
    showSaveDialog: async () => null,
    writeFile: async (path, data) => { files.set(path, data); },
    replaceFile: async (from, to) => {
      const data = files.get(from);
      if (data === undefined) throw new Error('Missing temporary file');
      files.set(to, data);
      files.delete(from);
    },
    ensureDir: async () => {},
    copyFile: async (from, to) => { files.set(to, (await readFile(from)).data); },
    readDir: async path => {
      const entries = new Map<string, { name: string; path: string; isDirectory: boolean }>();
      for (const file of files.keys()) {
        if (!file.startsWith(`${path}/`)) continue;
        const relative = file.slice(path.length + 1);
        const name = relative.split('/')[0];
        entries.set(name, { name, path: `${path}/${name}`, isDirectory: relative.includes('/') });
      }
      return [...entries.values()];
    },
    exists: async path => files.has(path) || [...files.keys()].some(file => file.startsWith(`${path}/`)),
    join: async (...parts) => parts.join('/'),
    dirname: async path => path.slice(0, path.lastIndexOf('/')),
    basename: async path => path.slice(path.lastIndexOf('/') + 1),
    extname: async path => path.slice(path.lastIndexOf('.')),
  };
  const catalog = new TemplatePackageCatalog();
  const discovery = new TemplatePackageDiscovery(fileAccess);
  catalog.setRefreshHandler(async () => {
    const result = await discovery.discoverFromLibraryRoots({ libraryRoots: ['/user', '/project', '/library'], projectRoot: '/project' });
    if (result.issues.length) throw new Error(result.issues.map(issue => issue.message).join('; '));
    catalog.setPackages(result.packages);
  });
  const writePackage = async (scope: 'user' | 'project', id: string, documents: unknown[]) => {
    const root = scope === 'project' ? `/project/template/${id}` : `/user/templates/${id}`;
    files.set(`${root}/manifest.v2.json`, JSON.stringify({
      manifestSchemaVersion: 2,
      template: { id, name: id, version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      performanceAnnotations: documents,
    }));
    await catalog.refresh();
  };
  const performances = new Live2DPerformanceCatalog(
    fileAccess,
    async reference => `/project/${reference}`,
    includeMetadata => discoverExternalPerformanceFiles(
      [...files.keys()].filter(path => path.endsWith('.motion3.json')).map(path => ({
        key: { kind: 'live2dMotion' as const, name: 'wave' },
        namespace: 'project',
        portablePath: path.slice('/project/'.length),
        source: 'convention' as const,
      })),
      fileAccess,
      async candidate => `/project/${candidate.portablePath}`,
      includeMetadata,
    ),
  );
  const context = new PerformanceSceneContext({
    schemaVersion: 5,
    sceneId: 'annotations',
    meta: { title: 'Annotations', characters: [{ id: 'hero', name: 'Hero', model: 'default.model3.json' }] },
    statements: [
      { id: 'before', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } },
      { id: 'change', type: 'characterPresence', time: 1, params: { id: 'hero', mode: 'enter', model: 'outfit.model3.json' } },
      { id: 'after', type: 'characterPerformance', time: 2, params: { target: 'hero', motion: '' } },
    ],
  });
  const query = (statementId = 'before') => performances.query({
    context,
    locator: { kind: 'statement', statementId },
    profileProvider: createPerformanceProfileProviderFromTemplatePackages(catalog.getPackages()),
  });
  const browse = (includeFileMetadata = false) => performances.query({
    context,
    purpose: 'browse',
    includeFileMetadata,
    locator: { kind: 'statement', statementId: 'before' },
    profileProvider: createPerformanceProfileProviderFromTemplatePackages(catalog.getPackages()),
  });
  return { files, fileAccess, catalog, writePackage, performances, query, context, browse };
}

describe('exact performance annotations reading', () => {
  it('preserves unknown source fields through round-trip serialization and transport', async () => {
    const f = memory();
    const unknownDocument = {
      ...baseDocument,
      futureDocument: { enabled: true },
      annotations: [{
        ...baseDocument.annotations[0],
        futureAnnotation: [1, 2],
        resource: { ...baseDocument.annotations[0].resource, futureResource: 'kept' },
      }],
    };
    const session = new CompatiblePerformanceAnnotationSession(unknownDocument);
    const updated = {
      ...parsePerformanceAnnotationDocument(unknownDocument),
      annotations: parsePerformanceAnnotationDocument(unknownDocument).annotations.map(item => ({ ...item, description: 'Updated' })),
    };
    const serialized = session.serialize(updated);
    const installed = createLoadedTemplatePackage({
      manifestSchemaVersion: 2,
      template: { id: 'exact.pkg', name: 'Exact', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      performanceAnnotations: [serialized],
    }, { scope: 'community', packageRoot: '/new-machine/template' });
    expect(installed.manifest.performanceAnnotations?.[0]).toMatchObject({
      futureDocument: { enabled: true },
      annotations: [{ description: 'Updated', futureAnnotation: [1, 2], resource: { futureResource: 'kept' } }],
    });
    f.catalog.setPackages([installed]);
    const entry = (await f.query()).entries[0];
    expect(entry.annotations[0]).toMatchObject({ description: 'Updated', namespace: 'exact.pkg', resourceNamespace: 'resources' });
    expect((await f.query('after')).entries[0].annotations).toEqual([]);
    expect(createTemplatePackageView([...f.catalog.getPackages()]).performanceAnnotations).toHaveLength(1);
  });

  it('gives project scope priority, diagnoses same-scope conflicts, and revises effective descriptions', async () => {
    const f = memory();
    await f.writePackage('user', 'tpl.annotations', [baseDocument]);
    const template = await f.query();
    expect(template.entries[0].annotations[0]?.description).toBe('Wave');
    await f.writePackage('project', 'proj.annotations', [{
      ...baseDocument,
      id: 'project',
      annotations: [{ ...baseDocument.annotations[0], description: 'Project wave' }],
    }]);
    const project = await f.query();
    expect(project.entries[0].annotations[0]).toMatchObject({ description: 'Project wave', scope: 'project' });
    expect(project.revision).not.toBe(template.revision);
    expect(createPerformanceProfileProviderFromTemplatePackages(f.catalog.getPackages(), [])?.listAnnotations?.()).toHaveLength(1);
    await f.writePackage('project', 'proj.annotations.2', [{
      ...baseDocument,
      id: 'conflicting-project',
      annotations: [{ ...baseDocument.annotations[0], description: 'Another wave' }],
    }]);
    const conflict = await f.query();
    expect(conflict.entries[0].annotations).toEqual([]);
    expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ code: 'annotation-conflict' }));
    expect(conflict.revision).not.toBe(project.revision);
    expect(f.performances.resolveSelection(conflict, { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' })).toMatchObject({ ok: true });
  });

  it('rejects future versions and discriminators', () => {
    expect(performanceAnnotationCompatibilityAdapter.inspect({ ...baseDocument, schemaVersion: 2 }).status).toBe('incompatible');
    for (const schemaVersion of [NaN, 1.5, 0, -1, '1', undefined]) {
      expect(performanceAnnotationCompatibilityAdapter.inspect({ ...baseDocument, schemaVersion }).status).toBe('invalid');
    }
    expect(performanceAnnotationCompatibilityAdapter.inspect({
      ...baseDocument,
      annotations: [{ ...baseDocument.annotations[0], resource: { kind: 'futureSource' } }],
    }).status).toBe('incompatible');
  });

  it('tracks unresolved annotations and resolves them once backing files appear', async () => {
    const f = memory();
    const annotations: PerformanceAnnotationDocument = {
      schemaVersion: 1,
      id: 'drafts',
      name: 'Drafts',
      annotations: [
        { id: 'external', kind: 'motion', resource: { kind: 'externalFile', file: 'motions/a/wave.motion3.json' }, description: 'External wave' },
        { id: 'model', kind: 'motion', resource: { kind: 'modelEntry', model: 'missing.model3.json', key: 'sdk/wave' }, description: 'Future model wave' },
      ],
    };
    await f.writePackage('project', 'proj.drafts', [annotations]);
    const missing = await f.browse(true);
    expect(missing.unresolvedAnnotations?.map(item => item.annotation.id)).toEqual(['external', 'model']);
    const motionFile = JSON.stringify({ Meta: { Duration: 1 }, Curves: [] });
    f.files.set('/project/motions/a/wave.motion3.json', motionFile);
    f.files.set('/project/missing.model3.json', model);
    const installed = await f.browse(true);
    expect(installed.unresolvedAnnotations).toEqual([]);
    expect(installed.externalFiles.find(entry => entry.identity.reference === 'motions/a/wave.motion3.json'))
      .toMatchObject({ annotations: [{ description: 'External wave' }], status: 'discovered', applicationStatus: 'unsupported' });
    expect(installed.entries.find(entry => entry.identity.model === 'missing.model3.json')?.annotations[0].description)
      .toBe('Future model wave');
    const capabilities = await createModelCapabilityPort(
      f.performances,
      () => ({ profileProvider: createPerformanceProfileProviderFromTemplatePackages(f.catalog.getPackages()) }),
    ).queryAt({ document: f.context.document, locator: { kind: 'statement', statementId: 'before' } });
    expect(capabilities.motions).toEqual([{ key: 'sdk/wave' }]);
  });
});
