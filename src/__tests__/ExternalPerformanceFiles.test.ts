import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { IFileAccess } from '../services/io/IFileAccess';
import { DEFAULT_PROJECT_ASSET_ROOTS, type ProjectState } from '../api/types/project';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import { ProjectPathResolver } from '../services/io/ProjectPathResolver';
import { ProjectResourceService } from '../services/io/ProjectResourceService';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { ResourceAuthoringService } from '../services/resource-authoring/ResourceAuthoringService';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { resolveExternalPerformanceFile } from '../services/live2d/ExternalPerformanceFiles';

function fixture() {
  const motion = JSON.stringify({ Meta: { Duration: 2, FadeInTime: 0.5 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX' }] });
  const files = new Map([
    ['/project/figure/legacy/wave.mtn', '$fps=30\n$fadein=250\nPARAM_ANGLE_X=0,1,0'],
    ['/project/figure/other/wave.motion3.json', motion],
    ['/project/figure/smile.exp.json', JSON.stringify({ params: [{ id: 'PARAM_MOUTH_OPEN_Y' }], fade_in: 300 })],
    ['/project/figure/smile.exp3.json', JSON.stringify({ Parameters: [{ Id: 'ParamMouthOpenY' }] })],
    ['/project/figure/model.model3.json', JSON.stringify({ FileReferences: { Motions: { wave: [{ File: 'other/wave.motion3.json', FadeInTime: 1 }] } } })],
    ['/templates/pack/assets/wave.motion3.json', motion],
    ['/library/wave.motion3.json', motion],
    ['/bound/bound.exp3.json', JSON.stringify({ Parameters: [] })],
  ]);
  const project: ProjectState = {
    rootPath: '/project', projectFilePath: '/project/project.json',
    metadata: { projectId: 'p', projectVersion: 2, name: 'P', createdAt: '', updatedAt: '', defaultSceneId: 's', scenes: [], assetRoots: DEFAULT_PROJECT_ASSET_ROOTS, templates: { enabledTemplateIds: ['pack'] } },
  };
  const fileAccess = mock<IFileAccess>();
  fileAccess.stat = async () => null;
  fileAccess.join.mockImplementation(async (...parts) => parts.join('/').replace(/\/+/g, '/'));
  fileAccess.dirname.mockImplementation(async path => path.slice(0, path.lastIndexOf('/')));
  fileAccess.basename.mockImplementation(async path => path.split('/').at(-1) ?? '');
  fileAccess.extname.mockImplementation(async path => `.${path.split('.').at(-1)}`);
  fileAccess.exists.mockImplementation(async path => files.has(path) || [...files.keys()].some(file => file.startsWith(`${path}/`)));
  fileAccess.readFile.mockImplementation(async path => {
    const data = files.get(path);
    if (data === undefined) throw new Error(`Missing: ${path}`);
    return { path, data };
  });
  fileAccess.copyFile.mockImplementation(async (from, to) => { files.set(to, files.get(from)!); });
  fileAccess.readDir.mockImplementation(async path => {
    const entries = new Map<string, { name: string; isDirectory: boolean; path: string }>();
    for (const file of files.keys()) {
      if (!file.startsWith(`${path}/`)) continue;
      const relative = file.slice(path.length + 1);
      const name = relative.split('/')[0];
      entries.set(name, { name, path: `${path}/${name}`, isDirectory: relative.includes('/') });
    }
    return [...entries.values()];
  });
  const resources = new ProjectResourceService(fileAccess, new ProjectPathResolver(), () => [{ id: 'lib', path: '/library' }, { id: 'bound', path: '/ignored' }], () => project, () => ({ p: { bound: '/bound' } }));
  const templates = new TemplatePackageCatalog([{
    source: { scope: 'user', packageRoot: '/templates/pack' },
    manifest: { manifestSchemaVersion: 2, template: { id: 'pack', name: 'Pack', version: '1' }, assets: { root: 'assets', index: [{ id: 'hero:wave', kind: 'live2dMotion', path: 'wave.motion3.json', metadata: { ownerId: 'hero', outfitId: 'school', fadeInSeconds: 7 } }] } },
  }]);
  const service = new ResourceAuthoringService(fileAccess, resources, templates);
  const catalog = new Live2DPerformanceCatalog(fileAccess, reference => resources.resolveForRead(reference), include => service.discoverPerformanceFiles(include));
  const document: CurrentSceneDocument = { schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 's', meta: { title: 'S', characters: [{ id: 'hero', name: 'Hero', model: 'figure/model.model3.json' }] }, statements: [{ id: 'act', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } }] };
  const input = { context: new PerformanceSceneContext(document), locator: { kind: 'statement' as const, statementId: 'act' }, purpose: 'browse' as const };
  return { files, fileAccess, resources, service, catalog, input, document };
}

describe('external performance discovery through the shared catalog', () => {
  it('discovers all formats and portable project/template/mount sources without reading performance files', async () => {
    const f = fixture();
    const snapshot = await f.catalog.query(f.input);
    expect(snapshot.externalFiles).toHaveLength(7);
    expect(snapshot.externalFiles.map(entry => entry.identity.reference)).toEqual(expect.arrayContaining(['figure/legacy/wave.mtn', 'figure/other/wave.motion3.json', 'figure/smile.exp.json', 'figure/smile.exp3.json', 'pack@wave.motion3.json', '@mount/lib/wave.motion3.json', '@mount/bound/bound.exp3.json']));
    expect(f.fileAccess.readFile.mock.calls.map(([path]) => path)).toEqual(['/project/figure/model.model3.json']);
    expect(snapshot.externalFiles.every(entry => entry.status === 'discovered' && entry.applicationStatus === 'unsupported' && !entry.metadata)).toBe(true);
    expect(snapshot.externalFiles.find(entry => entry.identity.reference === 'figure/legacy/wave.mtn')?.declarations[0].key.ownerId).toBeUndefined();
    expect(snapshot.externalFiles.find(entry => entry.identity.reference === 'pack@wave.motion3.json')?.declarations).toContainEqual(expect.objectContaining({ key: expect.objectContaining({ ownerId: 'hero', outfitId: 'school' }) }));
    expect(snapshot.entries).toHaveLength(1);
    expect(f.fileAccess.copyFile).not.toHaveBeenCalled();
    f.service.dispose();
  });

  it('preserves two model declarations of one physical file alongside the independent file identity', async () => {
    const f = fixture();
    f.files.set('/project/figure/second.model3.json', JSON.stringify({ FileReferences: { Motions: { wave: [{ File: 'other/wave.motion3.json', FadeInTime: 3 }] } } }));
    f.document.meta.characters!.push({ id: 'other', name: 'Other', model: 'figure/second.model3.json' });
    const snapshot = await f.catalog.query({ ...f.input, context: new PerformanceSceneContext(f.document), includeFileMetadata: true });
    expect(snapshot.entries.map(entry => [entry.identity.model, entry.declarations[0].fadeInSeconds, entry.declarations[0].metadata?.source.reference])).toEqual([
      ['figure/model.model3.json', 1, 'figure/other/wave.motion3.json'],
      ['figure/second.model3.json', 3, 'figure/other/wave.motion3.json'],
    ]);
    expect(snapshot.externalFiles.filter(entry => entry.identity.reference === 'figure/other/wave.motion3.json')).toHaveLength(1);
    f.service.dispose();
  });

  it('keeps file metadata separate from declarations and recovers metadata failures on retry', async () => {
    const f = fixture();
    f.files.set('/project/figure/smile.exp3.json', '{bad');
    const first = await f.catalog.query({ ...f.input, includeFileMetadata: true });
    const template = first.externalFiles.find(entry => entry.identity.reference === 'pack@wave.motion3.json')!;
    expect(template.metadata).toMatchObject({ durationSeconds: 2, fadeInSeconds: 0.5, parameterIds: ['ParamAngleX'] });
    expect(template.declarations[0].metadata).toMatchObject({ fadeInSeconds: 7 });
    expect(first.externalFiles.find(entry => entry.identity.reference === 'figure/smile.exp3.json')?.status).toBe('failed');
    expect(first.externalDiagnostics).toContainEqual(expect.objectContaining({ reference: 'figure/smile.exp3.json' }));
    f.files.set('/project/figure/smile.exp3.json', JSON.stringify({ Parameters: [] }));
    const retry = await f.catalog.query({ ...f.input, includeFileMetadata: true });
    expect(retry.externalFiles.find(entry => entry.identity.reference === 'figure/smile.exp3.json')?.status).toBe('discovered');
    expect(retry.revision).not.toBe(first.revision);
    expect(retry.externalFiles.find(entry => entry.identity.reference === 'figure/legacy/wave.mtn')?.metadata).toMatchObject({ format: 'cubism2-motion', fadeInSeconds: 0.25 });
    f.service.dispose();
  });

  it('diagnoses ambiguous short names and refuses external scene writes without adopting template resources', async () => {
    const f = fixture();
    const snapshot = await f.catalog.query(f.input);
    const discovery = { entries: snapshot.externalFiles, diagnostics: snapshot.externalDiagnostics };
    expect(resolveExternalPerformanceFile(discovery, 'wave', 'motion')).toMatchObject({ status: 'ambiguous', diagnostic: { code: 'ambiguous' } });
    expect(resolveExternalPerformanceFile(discovery, 'pack@hero:wave', 'motion')).toMatchObject({ status: 'resolved', entry: { identity: { reference: 'pack@wave.motion3.json' } } });
    const before = structuredClone(f.document);
    expect(f.catalog.resolveSelection(snapshot, { kind: 'externalFile', file: 'pack@wave.motion3.json' })).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: 'pack@wave.motion3.json' })).toMatchObject({ ok: false, reason: 'resource-not-found' });
    expect(f.document).toEqual(before);
    expect(f.fileAccess.copyFile).not.toHaveBeenCalled();
    const entry = snapshot.externalFiles.find(candidate => candidate.identity.reference === 'pack@wave.motion3.json')!;
    const adopted = await f.service.materializeCandidate('pack@hero:wave', entry.declarations[0]);
    expect(adopted.reference).toBe('figure/pack/wave.motion3.json');
    expect(adopted.receipt.operation).toBe('copied-template-resource');
    expect(f.files.get('/project/figure/pack/wave.motion3.json')).toBe(f.files.get('/templates/pack/assets/wave.motion3.json'));
    f.service.dispose();
  });
});
