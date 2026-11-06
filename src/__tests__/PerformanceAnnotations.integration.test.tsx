// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IFileAccess } from '../services/io/IFileAccess';
import { discoverExternalPerformanceFiles } from '../services/live2d/ExternalPerformanceFiles';
import { createModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { createLoadedTemplatePackage, createTemplatePackageView } from '../services/template-package/TemplatePackageLoader';
import { TemplatePerformanceProfileAuthoringService } from '../services/template-package/TemplatePerformanceProfileAuthoring';
import { createPerformanceProfileProviderFromTemplatePackages } from '../services/template-package/TemplatePerformanceProfileProvider';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { parsePerformanceAnnotationDocument, performanceAnnotationCompatibilityAdapter, type PerformanceAnnotationDocument } from '../services/live2d/PerformanceAnnotations';
import { PerformanceAnnotationEditor } from '../ui/templates/PerformanceAnnotationEditor';

afterEach(cleanup);
const model = JSON.stringify({ FileReferences: { Motions: { 'sdk/wave': [{ File: 'wave.motion3.json' }] } } });
const baseDocument: PerformanceAnnotationDocument = { schemaVersion: 1, id: 'exact', name: 'Exact', annotations: [{
  id: 'wave', kind: 'motion', resource: { kind: 'modelEntry', model: 'default.model3.json', key: 'sdk/wave' }, description: 'Wave', resourceNamespace: 'resources',
}] };
function memory() {
  const files = new Map<string, string>([['/project/default.model3.json', model], ['/project/outfit.model3.json', model], ['/project/wave.motion3.json', JSON.stringify({ Meta: { Duration: 1 }, Curves: [] })]]);
  const readFile = async (path: string) => {
    const data = files.get(path); if (data === undefined) throw new Error(`Missing ${path}`); return { path, data };
  };
  const fileAccess: IFileAccess = {
    readFile, readAsset: readFile, showOpenDialog: async () => null, showSaveDialog: async () => null,
    writeFile: async (path, data) => { files.set(path, data); },
    replaceFile: async (from, to) => { const data = files.get(from); if (data === undefined) throw new Error('Missing temporary file'); files.set(to, data); files.delete(from); },
    ensureDir: async () => {}, copyFile: async (from, to) => { files.set(to, (await readFile(from)).data); },
    readDir: async path => {
      const entries = new Map<string, { name: string; path: string; isDirectory: boolean }>();
      for (const file of files.keys()) {
        if (!file.startsWith(`${path}/`)) continue;
        const relative = file.slice(path.length + 1); const name = relative.split('/')[0];
        entries.set(name, { name, path: `${path}/${name}`, isDirectory: relative.includes('/') });
      }
      return [...entries.values()];
    }, exists: async path => files.has(path) || [...files.keys()].some(file => file.startsWith(`${path}/`)),
    join: async (...parts) => parts.join('/'), dirname: async path => path.slice(0, path.lastIndexOf('/')),
    basename: async path => path.slice(path.lastIndexOf('/') + 1), extname: async path => path.slice(path.lastIndexOf('.')),
  };
  const catalog = new TemplatePackageCatalog();
  const discovery = new TemplatePackageDiscovery(fileAccess);
  catalog.setRefreshHandler(async () => {
    const result = await discovery.discoverFromLibraryRoots({ libraryRoots: ['/user', '/project', '/library'], projectRoot: '/project' });
    if (result.issues.length) throw new Error(result.issues.map(issue => issue.message).join('; '));
    catalog.setPackages(result.packages);
  });
  const service = new TemplatePerformanceProfileAuthoringService(fileAccess, catalog, {
    getAuthoringRoot: async () => '/user', getProjectRoot: () => '/project',
    listAnnotationResources: async () => [{ kind: 'motion', resource: { kind: 'modelEntry', model: 'default.model3.json', key: 'sdk/wave' }, label: 'Default · sdk/wave' }],
  });
  const performances = new Live2DPerformanceCatalog(fileAccess, async reference => `/project/${reference}`, includeMetadata => discoverExternalPerformanceFiles(
    [...files.keys()].filter(path => path.endsWith('.motion3.json')).map(path => ({ key: { kind: 'live2dMotion' as const, name: 'wave' }, namespace: 'project', portablePath: path.slice('/project/'.length), source: 'convention' as const })),
    fileAccess, async candidate => `/project/${candidate.portablePath}`, includeMetadata,
  ));
  const context = new PerformanceSceneContext({ schemaVersion: 5, sceneId: 'annotations', meta: { title: 'Annotations', characters: [{ id: 'hero', name: 'Hero', model: 'default.model3.json' }] }, statements: [
    { id: 'before', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } },
    { id: 'change', type: 'characterPresence', time: 1, params: { id: 'hero', mode: 'enter', model: 'outfit.model3.json' } },
    { id: 'after', type: 'characterPerformance', time: 2, params: { target: 'hero', motion: '' } },
  ] });
  const query = (statementId = 'before') => performances.query({ context, locator: { kind: 'statement', statementId }, profileProvider: createPerformanceProfileProviderFromTemplatePackages(catalog.getPackages()) });
  const browse = (includeFileMetadata = false) => performances.query({ context, purpose: 'browse', includeFileMetadata, locator: { kind: 'statement', statementId: 'before' }, profileProvider: createPerformanceProfileProviderFromTemplatePackages(catalog.getPackages()) });
  return { files, fileAccess, catalog, service, performances, query, context, browse };
}

describe('exact performance annotation authoring', () => {
  it.each(['user', 'project'] as const)('edits a library annotation in %s scope without relocating its resources or conflicting with the original', async scope => {
    const f = memory();
    const root = '/library/templates/acting';
    const manifestPath = `${root}/manifest.v2.json`;
    const original = JSON.stringify({ manifestSchemaVersion: 2,
      template: { id: 'acting', name: 'Acting', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      assets: { root: 'assets', index: [{ id: 'acting.model', path: 'assets/model.model3.json', kind: 'live2dModel' }] },
      performanceAnnotations: [baseDocument],
    });
    f.files.set(manifestPath, original);
    f.files.set(`${root}/assets/model.model3.json`, model);
    await f.catalog.refresh();
    const target = f.service.listAnnotationTargets()[0];
    const document = { ...target.document, annotations: target.document.annotations.map(item => ({ ...item, description: 'Edited wave' })) };
    await f.service.saveAnnotations({ draft: { ...target, scope, document }, originalTemplateId: target.templateId, sourceDocument: target.document });

    const view = createTemplatePackageView([...f.catalog.getPackages()]);
    const asset = view.assetEntries.find(item => item.id === 'acting.model')!;
    expect((await f.fileAccess.readFile(`${asset.source.packageRoot}/${asset.path}`)).data).toBe(model);
    expect(asset.source.packageRoot).toBe(root);
    expect(f.files.get(manifestPath)).toBe(original);
    expect((await f.query()).entries[0].annotations[0]?.description).toBe('Edited wave');
    expect((await f.query()).diagnostics).not.toContainEqual(expect.objectContaining({ code: 'annotation-conflict' }));
    expect(f.service.listAnnotationTargets()).toHaveLength(1);
    expect(f.service.listAnnotationTargets()[0].document).toEqual(document);
  });

  it('selects a real resource, saves through the editor, reopens, and binds only to its exact model', async () => {
    const f = memory();
    render(<PerformanceAnnotationEditor service={f.service} revision={0} />);
    fireEvent.click(screen.getByRole('button', { name: '新建资源说明' }));
    fireEvent.click(screen.getByRole('combobox', { name: '从目录选择资源' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Default · sdk/wave' })).toBeTruthy());
    fireEvent.click(screen.getByRole('option', { name: 'Default · sdk/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '添加说明' }));
    fireEvent.change(screen.getByRole('textbox', { name: '资源说明 sdk/wave' }), { target: { value: '挥手致意' } });
    fireEvent.click(screen.getByRole('button', { name: '保存资源说明' }));
    await screen.findByText('资源说明已保存');
    expect((await f.query()).entries[0].annotations[0].description).toBe('挥手致意');
    expect((await f.query('after')).entries[0].annotations).toEqual([]);
    cleanup();
    render(<PerformanceAnnotationEditor service={f.service} revision={f.catalog.getRevision()} />);
    expect(screen.getByRole('textbox', { name: '资源说明 sdk/wave' })).toHaveValue('挥手致意');
  });

  it('preserves unknown source fields on save/load/edit/save and profile-only distribution/adoption', async () => {
    const f = memory();
    const unknownDocument = { ...baseDocument, futureDocument: { enabled: true }, annotations: [{ ...baseDocument.annotations[0], futureAnnotation: [1, 2], resource: { ...baseDocument.annotations[0].resource, futureResource: 'kept' } }] };
    const draft = { ...f.service.createAnnotationDraft(), document: unknownDocument };
    await f.service.saveAnnotations({ draft });
    const reopened = f.service.listAnnotationTargets()[0];
    const edited = { ...reopened, document: { ...parsePerformanceAnnotationDocument(reopened.document), annotations: parsePerformanceAnnotationDocument(reopened.document).annotations.map(item => ({ ...item, description: 'Updated' })) } };
    await f.service.saveAnnotations({ draft: edited, originalTemplateId: reopened.templateId, sourceDocument: reopened.document });
    vi.spyOn(f.fileAccess, 'showSaveDialog').mockResolvedValue('/export/manifest.v2.json');
    await f.service.exportAnnotationFile(edited, reopened.document);
    const transported = f.files.get('/export/manifest.v2.json')!;
    const installed = createLoadedTemplatePackage(JSON.parse(transported), { scope: 'community', packageRoot: '/new-machine/template' });
    expect(installed.manifest.performanceAnnotations?.[0]).toMatchObject({ futureDocument: { enabled: true }, annotations: [{ description: 'Updated', futureAnnotation: [1, 2], resource: { futureResource: 'kept' } }] });
    expect(installed.manifest.assets).toBeUndefined();
    f.catalog.setPackages([installed]);
    const entry = (await f.query()).entries[0];
    expect(entry.annotations[0]).toMatchObject({ description: 'Updated', namespace: edited.templateId, resourceNamespace: 'resources' });
    expect((await f.query('after')).entries[0].annotations).toEqual([]);
    expect(JSON.stringify(installed.manifest.performanceAnnotations)).not.toContain('/new-machine');
  });

  it('gives project scope priority, diagnoses same-scope conflicts, and revises effective descriptions', async () => {
    const f = memory();
    const draft = { ...f.service.createAnnotationDraft(), document: baseDocument };
    await f.service.saveAnnotations({ draft });
    const template = await f.query();
    await f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft('project'), document: { ...baseDocument, id: 'project', annotations: [{ ...baseDocument.annotations[0], description: 'Project wave' }] } } });
    const project = await f.query();
    expect(project.entries[0].annotations[0]).toMatchObject({ description: 'Project wave', scope: 'project' });
    expect(project.revision).not.toBe(template.revision);
    // Project annotations remain explicit project facts even with no enabled distributable templates.
    expect(createPerformanceProfileProviderFromTemplatePackages(f.catalog.getPackages(), [])?.listAnnotations?.()).toHaveLength(1);
    await f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft('project'), document: { ...baseDocument, id: 'project', annotations: [{ ...baseDocument.annotations[0], description: 'Another wave' }] } } });
    const conflict = await f.query();
    expect(conflict.entries[0].annotations).toEqual([]);
    expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ code: 'annotation-conflict' }));
    expect(conflict.revision).not.toBe(project.revision);
    expect(f.performances.resolveSelection(conflict, { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' })).toMatchObject({ ok: true });
  });

  it('rejects future versions and discriminators before replacing any authored file', async () => {
    const f = memory();
    expect(performanceAnnotationCompatibilityAdapter.inspect({ ...baseDocument, schemaVersion: 2 }).status).toBe('incompatible');
    for (const schemaVersion of [NaN, 1.5, 0, -1, '1', undefined]) {
      expect(performanceAnnotationCompatibilityAdapter.inspect({ ...baseDocument, schemaVersion }).status).toBe('invalid');
    }
    expect(performanceAnnotationCompatibilityAdapter.inspect({ ...baseDocument, annotations: [{ ...baseDocument.annotations[0], resource: { kind: 'futureSource' } }] }).status).toBe('incompatible');
    const before = [...f.files];
    const bad = { ...baseDocument, annotations: [{ ...baseDocument.annotations[0], resource: { kind: 'futureSource' } }] } as unknown as PerformanceAnnotationDocument;
    await expect(f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft(), document: bad } })).rejects.toThrow('不支持此标注来源');
    expect([...f.files]).toEqual(before);
  });
  it('retains file and missing-model drafts, reattaches exact identities after installation, and rejects scene writes', async () => {
    const f = memory();
    const annotations: PerformanceAnnotationDocument = { schemaVersion: 1, id: 'drafts', name: 'Drafts', annotations: [
      { id: 'external', kind: 'motion', resource: { kind: 'externalFile', file: 'motions/a/wave.motion3.json' }, description: 'External wave' },
      { id: 'model', kind: 'motion', resource: { kind: 'modelEntry', model: 'missing.model3.json', key: 'sdk/wave' }, description: 'Future model wave' },
    ] };
    const draft = { ...f.service.createAnnotationDraft('project'), document: annotations };
    await f.service.saveAnnotations({ draft });
    expect([...f.files.keys()]).toContain(`/project/template/${draft.templateId}/manifest.v2.json`);
    const missing = await f.browse(true);
    expect(missing.unresolvedAnnotations?.map(item => item.annotation.id)).toEqual(['external', 'model']);
    expect(missing.diagnostics.filter(item => item.code === 'annotation-unresolved')).toHaveLength(2);
    expect(f.service.listAnnotationTargets()[0].document.annotations).toEqual(annotations.annotations);
    const motionFile = JSON.stringify({ Meta: { Duration: 1 }, Curves: [] });
    f.files.set('/project/motions/a/wave.motion3.json', motionFile);
    f.files.set('/project/motions/b/wave.motion3.json', motionFile);
    f.files.set('/project/missing.model3.json', model);
    const installed = await f.browse(true);
    expect(installed.unresolvedAnnotations).toEqual([]);
    expect(installed.revision).not.toBe(missing.revision);
    expect(installed.externalFiles.find(entry => entry.identity.reference === 'motions/a/wave.motion3.json')).toMatchObject({ annotations: [{ description: 'External wave' }], status: 'discovered', applicationStatus: 'unsupported' });
    expect(installed.externalFiles.find(entry => entry.identity.reference === 'motions/b/wave.motion3.json')?.annotations).toEqual([]);
    expect(installed.entries.find(entry => entry.identity.model === 'missing.model3.json')?.annotations[0].description).toBe('Future model wave');
    expect(f.performances.resolveSelection(installed, { kind: 'externalFile', file: 'motions/a/wave.motion3.json' })).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(f.performances.resolveSelection(installed, { kind: 'saved', resourceKind: 'motion', key: 'motions/a/wave.motion3.json' })).toMatchObject({ ok: false, reason: 'resource-not-found' });
    const capabilities = await createModelCapabilityPort(f.performances, () => ({ profileProvider: createPerformanceProfileProviderFromTemplatePackages(f.catalog.getPackages()) })).queryAt({ document: f.context.document, locator: { kind: 'statement', statementId: 'before' } });
    expect(capabilities.motions).toEqual([{ key: 'sdk/wave' }]);
    f.files.set('/project/motions/a/wave.motion3.json', '{bad');
    const failed = await f.browse(true);
    expect(failed.externalFiles.find(entry => entry.identity.reference === 'motions/a/wave.motion3.json')).toMatchObject({ status: 'failed', annotations: [{ description: 'External wave' }] });
    expect(failed.unresolvedAnnotations?.map(item => item.annotation.id)).toContain('external');
    expect(failed.revision).not.toBe(installed.revision);
    f.files.delete('/project/motions/a/wave.motion3.json');
    expect((await f.browse()).unresolvedAnnotations?.map(item => item.annotation.id)).toContain('external');
    const target = f.service.listAnnotationTargets()[0];
    const transported = createLoadedTemplatePackage(JSON.parse(f.service.exportAnnotations(target)), { scope: 'community', packageRoot: '/community/drafts' });
    expect(transported.manifest.performanceAnnotations?.[0].annotations).toEqual(annotations.annotations);
  });

  it('keeps external precedence and conflict rules without admitting writable resources', async () => {
    const f = memory();
    f.files.set('/project/external.motion3.json', JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }));
    const doc: PerformanceAnnotationDocument = { schemaVersion: 1, id: 'file', name: 'File', annotations: [{ id: 'file', kind: 'motion', resource: { kind: 'externalFile', file: 'external.motion3.json' }, description: 'Template explanation' }] };
    await f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft(), document: doc } });
    expect((await f.browse()).externalFiles[0].annotations?.[0].description).toBe('Template explanation');
    await f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft('project'), document: { ...doc, id: 'project', annotations: [{ ...doc.annotations[0], description: 'Project explanation' }] } } });
    expect((await f.browse()).externalFiles[0].annotations?.[0].description).toBe('Project explanation');
    await f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft('project'), document: { ...doc, id: 'conflicting-project', annotations: [{ ...doc.annotations[0], description: 'Conflicting explanation' }] } } });
    const conflict = await f.browse();
    expect(conflict.externalFiles[0].annotations).toEqual([]);
    expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ code: 'annotation-conflict' }));
    expect(conflict.entries).toHaveLength(1);
    f.files.delete('/project/external.motion3.json');
    expect((await f.browse()).diagnostics).toContainEqual(expect.objectContaining({ code: 'annotation-conflict' }));
  });

  it('saves and reopens an external draft through the existing authoring surface', async () => {
    const f = memory();
    render(<PerformanceAnnotationEditor service={f.service} revision={0} />);
    fireEvent.click(screen.getByRole('button', { name: '新建资源说明' }));
    fireEvent.click(screen.getByText('为未安装资源添加草稿'));
    fireEvent.click(screen.getByRole('combobox', { name: '草稿资源来源' }));
    fireEvent.click(screen.getByRole('option', { name: '独立文件' }));
    fireEvent.change(screen.getByRole('textbox', { name: '稳定文件引用' }), { target: { value: '@mount/library/wave.mtn' } });
    fireEvent.click(screen.getByRole('button', { name: '添加标注草稿' }));
    fireEvent.change(screen.getByRole('textbox', { name: '资源说明 @mount/library/wave.mtn' }), { target: { value: 'Library motion' } });
    fireEvent.click(screen.getByRole('button', { name: '保存资源说明' }));
    await screen.findByText('资源说明已保存');
    cleanup();
    render(<PerformanceAnnotationEditor service={f.service} revision={f.catalog.getRevision()} />);
    expect(screen.getByRole('textbox', { name: '资源说明 @mount/library/wave.mtn' })).toHaveValue('Library motion');
    expect(screen.getByText('未解析草稿 · 保留确切引用与说明')).toBeTruthy();
  });

  it('selects a discovered independent file and edits its explanation without creating a model key', async () => {
    const f = memory();
    f.files.set('/project/motions/installed.motion3.json', JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }));
    const discovered = (await f.browse()).externalFiles.find(entry => entry.identity.reference === 'motions/installed.motion3.json')!;
    vi.spyOn(f.service, 'listAnnotationResources').mockResolvedValue([{ kind: discovered.identity.kind, resource: { kind: 'externalFile', file: discovered.identity.reference }, label: '独立文件 · installed.motion3.json' }]);
    render(<PerformanceAnnotationEditor service={f.service} revision={0} />);
    fireEvent.click(screen.getByRole('button', { name: '新建资源说明' }));
    fireEvent.click(screen.getByRole('combobox', { name: '从目录选择资源' }));
    await waitFor(() => expect(screen.getByRole('option', { name: '独立文件 · installed.motion3.json' })).toBeTruthy());
    fireEvent.click(screen.getByRole('option', { name: '独立文件 · installed.motion3.json' }));
    fireEvent.click(screen.getByRole('button', { name: '添加说明' }));
    fireEvent.change(screen.getByRole('textbox', { name: '资源说明 motions/installed.motion3.json' }), { target: { value: 'Installed explanation' } });
    expect(screen.getByText('已发现独立文件 · 当前场景不支持应用')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存资源说明' }));
    await screen.findByText('资源说明已保存');
    expect((await f.browse()).externalFiles.find(entry => entry.identity.reference === discovered.identity.reference)?.annotations?.[0].description).toBe('Installed explanation');
    expect((await f.query()).entries[0].annotations).toEqual([]);
    cleanup();
    render(<PerformanceAnnotationEditor service={f.service} revision={f.catalog.getRevision()} />);
    expect(screen.getByRole('textbox', { name: '资源说明 motions/installed.motion3.json' })).toHaveValue('Installed explanation');
  });

  it('rejects stale source edits while preserving refreshed fields and template names', async () => {
    const f = memory();
    await f.service.saveAnnotations({ draft: { ...f.service.createAnnotationDraft(), templateName: 'Package name', document: baseDocument } });
    const old = f.service.listAnnotationTargets()[0];
    const manifestPath = [...f.files.keys()].find(path => path.endsWith('/manifest.v2.json'))!;
    const newer = JSON.parse(f.files.get(manifestPath)!);
    newer.performanceAnnotations[0].future = 'new data';
    newer.performanceAnnotations[0].annotations[0].description = 'Changed elsewhere';
    f.files.set(manifestPath, JSON.stringify(newer)); await f.catalog.refresh();
    await expect(f.service.saveAnnotations({ draft: { ...old, document: { ...old.document, name: 'Changed name' } }, originalTemplateId: old.templateId, sourceDocument: old.document })).rejects.toThrow('发生变化');
    expect(JSON.parse(f.files.get(manifestPath)!)).toMatchObject({ performanceAnnotations: [{ future: 'new data' }] });
    render(<PerformanceAnnotationEditor service={f.service} revision={f.catalog.getRevision()} />);
    fireEvent.change(screen.getByRole('textbox', { name: '说明名称' }), { target: { value: 'Document name' } });
    fireEvent.click(screen.getByRole('button', { name: '保存资源说明' }));
    await screen.findByText('资源说明已保存');
    expect(f.catalog.getPackages()[0].manifest.template.name).toBe('Package name');
    expect(f.catalog.getPackages()[0].manifest.performanceAnnotations?.[0].name).toBe('Document name');
  });

});
