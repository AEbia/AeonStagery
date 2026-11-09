import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IFileAccess } from '../services/io/IFileAccess';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { PerformanceDescriptionEditor, resolveDescriptionTarget, type DescriptionTarget } from '../services/live2d/PerformanceDescriptionEditing';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';
import { TemplatePerformanceProfileAuthoringService } from '../services/template-package/TemplatePerformanceProfileAuthoring';
import type { PerformanceItem } from '../ui/live2d/performanceBrowserModel';
import type { PerformanceAnnotation } from '../services/live2d/PerformanceAnnotations';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
const files: IFileAccess = {
  readFile: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readAsset: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readBinaryFile: async file => ({ path: file, data: Uint8Array.from(await fs.readFile(file)).buffer }),
  writeFile: async (file, data) => { await fs.writeFile(file, data); },
  writeBinaryFile: async (file, data) => { await fs.writeFile(file, new Uint8Array(data)); },
  replaceFile: (source, target) => fs.rename(source, target), ensureDir: async dir => { await fs.mkdir(dir, { recursive: true }); },
  copyFile: (source, target) => fs.copyFile(source, target),
  readDir: async dir => (await fs.readdir(dir, { withFileTypes: true })).map(entry => ({ name: entry.name, path: path.join(dir, entry.name), isDirectory: entry.isDirectory() })),
  exists: async file => fs.access(file).then(() => true, () => false), realpath: file => fs.realpath(file),
  join: async (...parts) => path.join(...parts), dirname: async file => path.dirname(file), basename: async file => path.basename(file), extname: async file => path.extname(file),
  showOpenDialog: async () => null, showSaveDialog: async () => null,
};
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'performance-description-')); roots.push(root);
  const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  await fs.writeFile(path.join(projectRoot, 'actor.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Motions: { 'cast/alice/wave': [{ File: 'wave.motion3.json' }] } } }));
  await fs.writeFile(path.join(projectRoot, 'wave.motion3.json'), JSON.stringify({ Version: 3, Meta: { Duration: 2, Fps: 30 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 2, 10] }] }));
  const catalog = new TemplatePackageCatalog();
  const discovery = new TemplatePackageDiscovery(files);
  catalog.setRefreshHandler(async () => { const result = await discovery.discoverFromLibraryRoots({ libraryRoots: [root, projectRoot], projectRoot }); catalog.setPackages(result.packages); });
  const packages = new PerformancePackageService(files, { getProjectRoot: () => projectRoot, resolveForRead: async reference => path.join(projectRoot, reference), catalog });
  const annotations = new TemplatePerformanceProfileAuthoringService(files, catalog, { getProjectRoot: () => projectRoot, getAuthoringRoot: async () => root });
  const editor = new PerformanceDescriptionEditor(packages, annotations);
  return { root, projectRoot, catalog, packages, annotations, editor };
}
const native: PerformanceItem = { id: 'native', key: 'wave', sourceKey: 'cast/alice/wave', namespace: '', name: 'wave', kind: 'motion', model: 'actor.model3.json', group: '当前角色', source: '模型自带' };
const annotationTarget: DescriptionTarget = { kind: 'annotation', resourceKind: 'motion', resource: { kind: 'modelEntry', model: native.model, key: native.sourceKey! } };
const annotation: PerformanceAnnotation = { id: 'wave', kind: 'motion', resource: { kind: 'modelEntry', model: native.model, key: native.sourceKey! }, description: 'Original' };

describe('description editing across real package and annotation persistence', () => {
  it('routes namespace/kind/sourceKey to the package entry and native aliases to the original identity', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'templates/shared');
    const created = await f.packages.createFromModel({ model: native.model, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination); await f.packages.bindModelOwner(native.model, 'cast/alice');
    const session = await f.packages.createReadSession();
    const target = resolveDescriptionTarget({ ...native, namespace: 'shared' }, session)!;
    expect(target).toEqual({ kind: 'package', packageId: 'shared', entryId: created.manifest.performanceResources!.entries[0].id });
    await f.editor.write(target, '挥手');
    expect((await f.packages.resolve(native.model, 'motion', 'shared@cast/alice:wave')).description).toBe('挥手');
    expect(resolveDescriptionTarget(native, session)).toEqual(annotationTarget);
    expect(resolveDescriptionTarget({ ...native, namespace: 'removed' }, session)).toBeNull();
    expect(resolveDescriptionTarget({ ...native, kind: 'expression', namespace: 'shared' }, session)).toBeNull();
    const external = { identity: { source: 'externalFile' as const, kind: 'motion' as const, reference: 'wave.motion3.json' }, name: 'wave', declarations: [], status: 'discovered' as const, applicationStatus: 'unsupported' as const };
    expect(resolveDescriptionTarget({ ...native, external }, session)).toEqual({ kind: 'annotation', resourceKind: 'motion', resource: { kind: 'externalFile', file: 'wave.motion3.json' } });
  });

  it('serializes rapid writes across documents and removes only the project override on clear', async () => {
    const f = await fixture();
    const template = { ...f.annotations.createAnnotationDraft('user'), document: { schemaVersion: 1 as const, id: 'base', name: 'Base', annotations: [annotation] } };
    await f.annotations.saveAnnotations({ draft: template });
    await Promise.all([
      f.editor.write(annotationTarget, 'First'),
      f.editor.write({ kind: 'annotation', resourceKind: 'expression', resource: { kind: 'externalFile', file: 'smile.exp3.json' } }, 'Smile'),
      f.editor.write(annotationTarget, 'Latest'),
    ]);
    let projects = f.annotations.listAnnotationTargets().filter(target => target.scope === 'project');
    expect(projects).toHaveLength(1);
    expect(projects[0].document.annotations).toHaveLength(2);
    expect(projects[0].document.annotations.find(item => item.kind === 'motion')?.description).toBe('Latest');
    await f.editor.write(annotationTarget, '   ');
    projects = f.annotations.listAnnotationTargets().filter(target => target.scope === 'project');
    expect(projects[0].document.annotations.map(item => item.description)).toEqual(['Smile']);
    expect(f.annotations.listAnnotationTargets().find(target => target.scope === 'user')?.document.annotations).toEqual([annotation]);
  });

  it('prefers a project document already containing the identity and preserves extension fields', async () => {
    const f = await fixture();
    const extended: PerformanceAnnotation & { extension: { keep: boolean } } = { ...annotation, extension: { keep: true } };
    const documents: [string, readonly PerformanceAnnotation[]][] = [['first', []], ['matching', [extended]]];
    for (const [id, annotations] of documents) {
      await f.annotations.saveAnnotations({ draft: { ...f.annotations.createAnnotationDraft('project'), templateId: id, document: { schemaVersion: 1, id, name: id, annotations } } });
    }
    await f.editor.write(annotationTarget, 'Changed');
    const targets = f.annotations.listAnnotationTargets();
    expect(targets.find(target => target.document.id === 'first')?.document.annotations).toEqual([]);
    expect(targets.find(target => target.document.id === 'matching')?.document.annotations).toEqual([expect.objectContaining({ id: 'wave', description: 'Changed', extension: { keep: true } })]);
  });

  it('passes the source document for stale rejection and recovers the write queue after a failure', async () => {
    const f = await fixture();
    const existing = await f.annotations.saveAnnotations({ draft: { ...f.annotations.createAnnotationDraft('project'), document: { schemaVersion: 1, id: 'notes', name: 'Notes', annotations: [annotation] } } });
    const save = f.annotations.saveAnnotations.bind(f.annotations);
    vi.spyOn(f.annotations, 'saveAnnotations').mockImplementationOnce(async input => {
      await save({ draft: { ...existing, document: { ...existing.document, annotations: [{ ...annotation, description: 'External edit' }] } }, originalTemplateId: existing.templateId, sourceDocument: existing.document });
      return save(input);
    });
    await expect(f.editor.write(annotationTarget, 'Stale')).rejects.toThrow(/其他位置/);
    expect(f.annotations.listAnnotationTargets()[0].document.annotations[0].description).toBe('External edit');
    await f.editor.write(annotationTarget, 'Retry');
    expect(f.annotations.listAnnotationTargets()[0].document.annotations[0].description).toBe('Retry');
  });
});
