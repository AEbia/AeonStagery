import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IFileAccess } from '../services/io/IFileAccess';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { preparePerformancePackages } from '../services/live2d/PerformancePackagePreparation';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { createModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';
import { validatePerformanceResourceCapabilities } from '../services/ai-authoring/PerformanceCapabilityGate';
import { SemanticScenePipeline } from '../services/semantic-scene/SemanticScenePipeline';
import { materializeResourceMotionDurations } from '../services/io/Live2DResourceMotionDuration';
import { inspectTemplatePackageArchive, installTemplatePackageArchive } from '../../electron/template-package-import';
import type { CurrentSceneDocument } from '../api/types/semantic-scene';
import type { Live2DPerformanceResource } from '../engine/runtime/Live2DRuntimeContracts';
import { CharacterAdapter } from '../api/adapters/CharacterAdapter';
import { live2DManager } from '../engine/Live2DManager';
import { CubismPixiLive2DAdapter } from '../engine/Live2DRuntimeAdapter';
import { CustomMotionConversionCommand } from '../services/timeline-authoring/CustomMotionConversionCommand';
import { SemanticDocumentCoordinator } from '../services/document/SemanticDocumentCoordinator';
import { SemanticAuthoringApplicationService } from '../services/timeline-authoring/SemanticAuthoringApplicationService';
import { DocumentStore } from '../ui/store/DocumentStore';
import { createCubismModelFixture } from './helpers/cubismModelFixture';
import { live2DStageState } from './helpers/live2DStageState';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

const nodeFiles: IFileAccess = {
  readFile: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readAsset: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readBinaryFile: async file => ({ path: file, data: Uint8Array.from(await fs.readFile(file)).buffer }),
  writeFile: async (file, data) => { await fs.writeFile(file, data); },
  writeBinaryFile: async (file, data) => { await fs.writeFile(file, new Uint8Array(data)); },
  replaceFile: (source, target) => fs.rename(source, target),
  ensureDir: async directory => { await fs.mkdir(directory, { recursive: true }); },
  copyFile: (source, target) => fs.copyFile(source, target),
  readDir: async directory => (await fs.readdir(directory, { withFileTypes: true })).map(entry => ({ name: entry.name, isDirectory: entry.isDirectory(), path: path.join(directory, entry.name) })),
  exists: async file => { try { await fs.access(file); return true; } catch { return false; } },
  realpath: file => fs.realpath(file),
  join: async (...parts) => path.join(...parts), dirname: async file => path.dirname(file), basename: async file => path.basename(file), extname: async file => path.extname(file),
  showOpenDialog: async () => null, showSaveDialog: async () => null,
};
const motion = (duration = 2) => JSON.stringify({ Version: 3, Meta: { Duration: duration, Fps: 30 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, duration, 10] }] });
const expression = JSON.stringify({ Type: 'Live2D Expression', Parameters: [{ Id: 'ParamAngleX', Value: 1, Blend: 'Add' }] });

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'performance-packages-')); roots.push(root);
  const project = path.join(root, 'project'); await fs.mkdir(project);
  const source = path.join(root, 'source'); await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'wave.motion3.json'), motion());
  await fs.writeFile(path.join(source, 'wave-copy.motion3.json'), motion());
  await fs.writeFile(path.join(source, 'smile.exp3.json'), expression);
  await fs.writeFile(path.join(source, 'model.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'model.moc3', Textures: [],
    Motions: { 'mygo/anon/wave': [{ File: 'wave.motion3.json', FadeInTime: 0.2 }], 'mygo/soyo/wave': [{ File: 'wave-copy.motion3.json' }] },
    Expressions: [{ Name: 'mygo/anon/smile', File: 'smile.exp3.json' }, { Name: 'mygo/anon/missing', File: 'missing.exp3.json' }],
  } }));
  await fs.writeFile(path.join(project, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'target.moc3', Textures: [] } }));
  const catalog = new TemplatePackageCatalog();
  const resolve = async (reference: string) => path.isAbsolute(reference) ? reference : path.join(project, reference);
  const service = new PerformancePackageService(nodeFiles, { getProjectRoot: () => project, resolveForRead: resolve, catalog });
  const create = async (id = 'shared', version = '1.0.0') => {
    const destination = path.join(root, `${id}-${version}`);
    const result = await service.createFromModel({ model: path.join(source, 'model.model3.json'), destination, id, name: id, version, descriptions: { 'mygo/anon/wave': '礼貌地挥手' } });
    return { ...result, destination };
  };
  const document: CurrentSceneDocument = { schemaVersion: 5, sceneId: 'test', meta: { title: 'Performance packages', characters: [{ id: 'renamed', name: '主角', model: 'target.model3.json' }] }, statements: [
    { id: 'move', type: 'characterPerformance', time: 0, params: { target: 'renamed', motion: { kind: 'resource', key: 'wave' }, expression: 'smile' } },
  ] };
  return { root, project, source, catalog, service, resolve, create, document };
}

describe('performance package service and scene integration', () => {
  it('reassigns selected entries independently of source prefixes while retaining files and concurrent descriptions', async () => {
    const f = await fixture();
    const made = await f.create(); await f.service.adopt(made.destination);
    const original = made.manifest.performanceResources!.entries;
    const wave = original.find(entry => entry.sourceKey === 'mygo/anon/wave')!;
    const smile = original.find(entry => entry.kind === 'expression')!;
    const sourceBefore = await fs.readFile(path.join(f.source, 'model.model3.json'), 'utf8');
    await Promise.all([
      f.service.writeDescriptions('shared', { [wave.id]: '新的说明' }),
      f.service.writeOwners('shared', { [wave.id]: '爱音', [smile.id]: '素世' }),
    ]);
    const entries = (await f.service.createReadSession()).manifests[0].performanceResources!.entries;
    expect(entries.find(entry => entry.id === wave.id)).toEqual({ ...wave, owner: '爱音', description: '新的说明' });
    expect(entries.find(entry => entry.id === smile.id)).toEqual({ ...smile, owner: '素世' });
    expect(entries.find(entry => entry.owner === 'mygo/soyo')).toEqual(original.find(entry => entry.owner === 'mygo/soyo'));
    expect(await f.service.resolve('target.model3.json', 'motion', 'shared@爱音:wave')).toMatchObject({ external: true, sourceKey: wave.sourceKey, description: '新的说明' });
    await expect(f.service.resolve('target.model3.json', 'motion', 'shared@mygo/anon:wave')).rejects.toMatchObject({ code: 'not-found' });
    expect(await f.service.listForModel('target.model3.json')).toContainEqual(expect.objectContaining({ key: 'shared@爱音:wave', owner: '爱音', sourceKey: wave.sourceKey }));
    await f.service.writeOwners('shared', { [wave.id]: null });
    expect(await f.service.resolve('target.model3.json', 'motion', 'wave')).toMatchObject({ external: true, sourceKey: wave.sourceKey });
    expect(await fs.readFile(path.join(f.source, 'model.model3.json'), 'utf8')).toBe(sourceBefore);
  });

  it('rejects stale, invalid and colliding role assignments atomically and allows a batch role swap', async () => {
    const f = await fixture();
    const made = await f.create(); await f.service.adopt(made.destination);
    const adopted = (await f.service.readState()).packages[0];
    const manifestPath = path.join(f.project, adopted.manifest);
    const before = await fs.readFile(manifestPath, 'utf8');
    const [first, second] = made.manifest.performanceResources!.entries.filter(entry => entry.kind === 'motion');
    for (const changes of [{ [first.id]: second.owner! }, { [first.id]: 'valid', stale: 'valid' }, { [first.id]: 'bad:role' }, { [first.id]: '' }]) {
      await expect(f.service.writeOwners('shared', changes)).rejects.toThrow();
      expect(await fs.readFile(manifestPath, 'utf8')).toBe(before);
    }
    await f.service.writeOwners('shared', { [first.id]: second.owner!, [second.id]: first.owner! });
    expect(await f.service.resolve('target.model3.json', 'motion', `shared@${second.owner}:wave`)).toMatchObject({ sourceKey: first.sourceKey });
    expect(await f.service.resolve('target.model3.json', 'motion', `shared@${first.owner}:wave`)).toMatchObject({ sourceKey: second.sourceKey });
  });

  it('collects only requested resources under the supplied role and rejects ambiguous or stale selections', async () => {
    const f = await fixture();
    const model = path.join(f.source, 'model.model3.json');
    const before = await fs.readFile(model, 'utf8');
    const destination = path.join(f.root, 'collected');
    const input = { model, destination, id: 'collected', name: 'Collected', version: '1.0.0', owner: '爱音' };
    const collected = await f.service.createFromModel({ ...input, resources: [{ kind: 'motion', key: 'mygo/anon/wave' }], descriptions: { 'mygo/anon/wave': '挥手' } });
    expect(collected.manifest.performanceResources!.entries).toEqual([expect.objectContaining({ name: 'wave', sourceKey: 'mygo/anon/wave', owner: '爱音', description: '挥手' })]);
    expect(collected.diagnostics).toEqual([]);
    await f.service.adopt(destination);
    await f.service.bindModelOwner('target.model3.json', '爱音');
    expect(await f.service.resolve('target.model3.json', 'motion', 'wave')).toMatchObject({ namespace: 'collected', description: '挥手' });
    expect(await fs.readFile(model, 'utf8')).toBe(before);
    const invalid = { ...input, destination: path.join(f.root, 'invalid') };
    await expect(f.service.createFromModel(invalid)).rejects.toThrow(/同名动作/);
    await expect(f.service.createFromModel({ ...invalid, owner: 'bad:role' })).rejects.toThrow(/角色名/);
    await expect(f.service.createFromModel({ ...invalid, resources: [{ kind: 'motion', key: 'removed' }] })).rejects.toThrow(/已变更/);
    expect(await nodeFiles.exists(path.join(invalid.destination, 'manifest.v2.json'))).toBe(false);
  });

  it('retains refresh failures across panel reads and retries scene preparation before clearing them', async () => {
    const f = await fixture();
    const first = await f.create();
    await f.service.adopt(first.destination);
    const updated = await f.create('shared', '2.0.0');
    f.catalog.setPackages([{ manifest: updated.manifest, source: { scope: 'user', packageRoot: updated.destination } }]);
    const prepare = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('Scene preparation failed')).mockResolvedValue(undefined);
    const service = new PerformancePackageService(nodeFiles, { getProjectRoot: () => f.project, resolveForRead: f.resolve, catalog: f.catalog, onChanged: prepare });
    const changed = vi.fn(); service.subscribe(changed);
    await expect(service.refreshInstalledPackages()).rejects.toThrow('Scene preparation failed');
    await service.createReadSession();
    expect(service.getUpdateDiagnostics()).toContainEqual(expect.objectContaining({ code: 'update-failed', message: 'Error: Scene preparation failed' }));
    expect(changed).toHaveBeenCalled();
    await service.refreshInstalledPackages();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(service.getUpdateDiagnostics()).toEqual([]);
  });

  it.each([undefined, 'missing.model3.json', '@mount/unavailable/model.model3.json'])(
    'keeps saved performances for unavailable model %s while preparing healthy peers', async model => {
      const f = await fixture();
      await f.service.adopt((await f.create()).destination);
      await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
      f.document.meta.characters!.push({ id: 'broken', name: 'Broken', model });
      f.document.statements.unshift({ id: 'broken-performance', type: 'characterPerformance', time: 0,
        params: { target: 'broken', motion: { kind: 'resource', key: 'wave', durationSeconds: 3 }, expression: 'smile' } });
      const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
        preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve) });

      const bundle = await pipeline.processDocument(f.document);

      expect(bundle.source.statements[0]).toEqual(f.document.statements[0]);
      expect(bundle.prepared.actions.filter(action => action.source.statementId === 'broken-performance').map(action => action.params))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ motion: expect.objectContaining({ kind: 'resource', key: 'wave', durationSeconds: 3 }) }),
          expect.objectContaining({ expression: 'smile' }),
        ]));
      expect(bundle.prepared.live2dPerformances).toHaveLength(2);
      expect(bundle.prepared.live2dPerformances!.every(item => item.model === 'target.model3.json')).toBe(true);
    },
  );

  it('still rejects unavailable performances on a readable model', async () => {
    const f = await fixture();
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
      preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve) });
    await expect(pipeline.processDocument(f.document)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('keeps fades distinct for logical motions sharing deduplicated bytes', async () => {
    const f = await fixture();
    const made = await f.create();
    const entries = made.manifest.performanceResources!.entries;
    const first = entries.find(entry => entry.sourceKey === 'mygo/anon/wave')!;
    const second = entries.find(entry => entry.sourceKey === 'mygo/soyo/wave')!;
    expect(first.files[0].file).toBe(second.files[0].file);
    made.manifest.performanceResources = { schemaVersion: 1, entries: entries.map(entry => entry === second
      ? { ...entry, files: [{ ...entry.files[0], fadeInSeconds: 0.8 }] } : entry) };
    await fs.writeFile(path.join(made.destination, 'manifest.v2.json'), JSON.stringify(made.manifest));
    await f.service.adopt(made.destination);
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    f.document.statements.push({ id: 'borrowed', type: 'characterPerformance', time: 3,
      params: { target: 'renamed', motion: { kind: 'resource', key: 'soyo:wave', durationSeconds: 2 } } });
    const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
      preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve) });
    const bundle = await pipeline.processDocument(f.document);
    const motions = bundle.prepared.live2dPerformances!.filter(item => item.resource.kind === 'motion');
    expect(motions.map(item => item.resource.metadata?.fadeIn)).toEqual([0.2, 0.8]);
    expect(new Set(motions.map(item => item.resource.runtimeKey)).size).toBe(2);
    expect(new Set(motions.map(item => item.resource.asset.source)).size).toBe(1);
    expect(bundle.prepared.actions.filter(action => action.action === 'playMotion').map(action => action.params.motion))
      .toEqual(motions.map(item => expect.objectContaining({ key: item.resource.runtimeKey })));
  });

  it.each(['upgrade', 'readopt'] as const)('preserves adopted-record extensions on %s', async mode => {
    const f = await fixture();
    const first = await f.create();
    await f.service.adopt(first.destination);
    const statePath = path.join(f.project, 'template/performance-packages.json');
    const raw = JSON.parse(await fs.readFile(statePath, 'utf8'));
    raw.extra = { project: true };
    raw.packages[0].extra = { nested: [1, { keep: true }] };
    await fs.writeFile(statePath, JSON.stringify(raw));
    const next = await f.create('shared', '2.0.0');
    if (mode === 'upgrade') {
      f.catalog.setPackages([{ manifest: next.manifest, source: { scope: 'user', packageRoot: next.destination } }]);
      await f.service.refreshInstalledPackages();
    } else await f.service.adopt(next.destination);
    const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));
    expect(saved).toMatchObject({ extra: raw.extra, packages: [{ id: 'shared', version: '2.0.0', extra: raw.packages[0].extra }] });
    expect(saved.packages[0].manifest).not.toBe(raw.packages[0].manifest);
  });

  it.each(['wave', 'shared@wave'])('converts and regenerates authored %s through the bound runtime', async key => {
    const f = await fixture();
    await f.service.adopt((await f.create()).destination);
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    f.document.statements[0].params = { target: 'renamed', motion: { kind: 'resource', key, durationSeconds: 2 } };
    const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
      preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve) });
    const { model } = createCubismModelFixture();
    const registered = new Map<string, Live2DPerformanceResource>();
    Object.assign(model, { getExternalMotionSource: (selected: string) => {
      const resource = registered.get(selected);
      return resource ? { source: resource.asset, metadata: resource.metadata } : null;
    } });
    const runtime = { runtimeFamily: 'cubism3-plus', adapterId: 'untitled-pixi-live2d-engine-cubism', supported: true } as const;
    const handle = new CubismPixiLive2DAdapter().createModelHandle('renamed', model, runtime);
    vi.stubGlobal('fetch', async (uri: string) => new Response(await fs.readFile(uri, 'utf8')));
    live2DStageState(live2DManager).characters.set('renamed', {
      id: 'renamed', model, modelPath: await f.resolve('target.model3.json'), sourceModel: 'target.model3.json',
      runtime, runtimeHandle: handle, config: {},
    });
    const store = new DocumentStore();
    const coordinator = new SemanticDocumentCoordinator(store, pipeline, {
      projectPreparedScene: async prepared => {
        await live2DManager.preparePerformanceResources(prepared.live2dPerformances ?? [], prepared.live2dMotionSelections ?? []);
        registered.clear();
        for (const item of prepared.live2dPerformances ?? []) registered.set(item.resource.runtimeKey, item.resource);
        for (const item of prepared.live2dMotionSelections ?? []) if (item.samplingResource) registered.set(item.runtimeKey, item.samplingResource);
      },
    });
    const authoring = new SemanticAuthoringApplicationService(store, coordinator);
    const adapter = new CharacterAdapter();
    const command = new CustomMotionConversionCommand({ authoring,
      sampleMotion: (id, selected, options) => adapter.sampleMotion(id, selected, options) });
    try {
      await coordinator.applyDocument(f.document);
      expect((await adapter.sampleMotion('renamed', key, { fps: 30 })).status).toBe('sampled');
      const request = { locator: { kind: 'statement' as const, statementId: 'move' }, density: 'standard' as const, origin: 'timeline-editor' as const };
      const converted = await command.convert(request);
      expect(converted.motion).toMatchObject({ derivedFrom: { key }, fadeInSeconds: 0.2,
        tracks: [expect.objectContaining({ parameterId: 'ParamAngleX' })] });
      expect((await command.convert(request)).motion.derivedFrom?.key).toBe(key);
      const saved = store.getCurrentSceneDocumentSnapshot();
      await authoring.undo();
      await authoring.undo();
      expect(store.getCurrentSceneDocumentSnapshot()?.statements[0].params).toMatchObject({ motion: { kind: 'resource', key } });
      const selected = await f.service.resolve('target.model3.json', 'motion', key);
      await fs.rm(await f.resolve(selected.reference));
      await coordinator.applyDocument(saved!);
      expect(store.getCurrentSceneDocumentSnapshot()?.statements[0].params).toMatchObject({ motion: { kind: 'custom', derivedFrom: { key } } });
      await expect(command.convert(request)).rejects.toMatchObject({ code: 'motion-source-unavailable' });
    } finally {
      live2DStageState(live2DManager).characters.clear();
      await live2DManager.preparePerformanceResources([]);
      handle.dispose({ mode: 'destroy' });
      vi.unstubAllGlobals();
    }
  });

  it('extracts declarations, deduplicates bytes, imports a ZIP, and survives removal of all source/library files', async () => {
    const f = await fixture(); const made = await f.create();
    expect(made.uniqueFiles).toBe(2);
    expect(made.manifest.performanceResources?.entries).toHaveLength(3);
    expect(made.diagnostics).toMatchObject([{ code: 'missing-file', key: 'mygo/anon/missing' }]);
    const chunks: Uint8Array[] = [];
    await f.service.exportArchive(made.destination, async bytes => { chunks.push(bytes); });
    const archive = path.join(f.root, 'shared.zip'); await fs.writeFile(archive, Buffer.concat(chunks));
    const installation = path.join(f.root, 'library');
    await installTemplatePackageArchive(await inspectTemplatePackageArchive(archive), installation, false);
    await f.service.adopt(path.join(installation, 'templates', 'shared'));
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    await fs.rm(installation, { recursive: true }); await fs.rm(f.source, { recursive: true });
    const session = await f.service.createReadSession();
    const selected = await f.service.resolve('target.model3.json', 'motion', 'wave', session);
    expect(selected).toMatchObject({ external: true, sourceKey: 'mygo/anon/wave', description: '礼貌地挥手', file: { durationSeconds: 2, fadeInSeconds: 0.2 } });
    expect(await fs.readFile(await f.resolve(selected.reference), 'utf8')).toBe(motion());
    expect(await f.service.resolve('target.model3.json', 'motion', 'soyo:wave', session)).toMatchObject({ sourceKey: 'mygo/soyo/wave' });
    await expect(f.service.resolve('target.model3.json', 'expression', 'soyo:smile', session)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('keeps dynamic short names in source while preparing timing, runtime registrations, AI descriptions and gates', async () => {
    const f = await fixture(); const made = await f.create(); await f.service.adopt(made.destination); await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    const pipeline = new SemanticScenePipeline({ resolveAsset: async ref => `file://${await f.resolve(ref)}`,
      createPreparation: async () => {
        const session = await f.service.createReadSession();
        return {
          prepareSource: async source => {
            const detached = structuredClone(source);
            await materializeResourceMotionDurations(detached, nodeFiles, f.resolve, async (model, key) => (await f.service.resolve(model, 'motion', key, session)).file.durationSeconds);
            return detached;
          },
          preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, async ref => `file://${await f.resolve(ref)}`, session),
        };
      },
    });
    const bundle = await pipeline.processDocument(f.document);
    expect(bundle.source.statements[0].params).toMatchObject({ motion: { kind: 'resource', key: 'wave', durationSeconds: 2 }, expression: 'smile' });
    expect(bundle.prepared.live2dPerformances).toHaveLength(2);
    expect(bundle.prepared.live2dPerformances?.[0]).toMatchObject({ model: 'target.model3.json', resource: { metadata: { allowPartial: true, requiredParameterIds: ['ParamAngleX'] } } });
    const reopened = await pipeline.processRawJson(JSON.stringify(bundle.source));
    expect(reopened.prepared.actions).toEqual(bundle.prepared.actions);
    const catalog = new Live2DPerformanceCatalog(nodeFiles, f.resolve, undefined, f.service);
    const capabilities = createModelCapabilityPort(catalog);
    const query = { document: bundle.source, locator: { kind: 'statement' as const, statementId: 'move' } };
    expect((await capabilities.queryAt(query)).motions).toContainEqual({ key: 'wave', description: '礼貌地挥手' });
    expect(await validatePerformanceResourceCapabilities(bundle.source, capabilities)).toEqual([]);
    for (const key of ['soyo:wave', 'mygo/soyo:wave', 'shared@wave', 'shared@soyo:wave']) {
      expect(await capabilities.resolveSelectionAt({ ...query, selection: { kind: 'saved', resourceKind: 'motion', key } })).toMatchObject({ ok: true });
    }

    const snapshot = await catalog.query({ context: new PerformanceSceneContext(bundle.source), locator: query.locator });
    expect(catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'expression', key: 'smile' })).toMatchObject({ ok: true, value: 'smile' });
  });

  it('resolves package order dynamically, automatically adopts only newer versions of adopted IDs, and changes revisions', async () => {
    const f = await fixture(); const a = await f.create('first'); const b = await f.create('second');
    await f.service.adopt(a.destination); await f.service.adopt(b.destination); await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    expect((await f.service.resolve('target.model3.json', 'motion', 'wave')).namespace).toBe('first');
    await f.service.setPackageOrder(['second', 'first']);
    expect((await f.service.resolve('target.model3.json', 'motion', 'wave')).namespace).toBe('second');
    expect((await f.service.resolve('target.model3.json', 'motion', 'first@wave')).namespace).toBe('first');
    await fs.writeFile(path.join(f.source, 'wave.motion3.json'), motion(4));
    const update = await f.create('second', '1.1.0'); const unrelated = await f.create('other', '9.0.0');
    f.catalog.setPackages([update, unrelated].map(pkg => ({ manifest: pkg.manifest, source: { scope: 'user', packageRoot: pkg.destination } })));
    const session = await f.service.createReadSession();
    expect(session.state.packages.map(pkg => [pkg.id, pkg.version])).toEqual([['second', '1.1.0'], ['first', '1.0.0']]);
    expect((await f.service.resolve('target.model3.json', 'motion', 'wave', session)).file.durationSeconds).toBe(4);
  });

  it('holds one immutable generation across an update between duration and runtime preparation', async () => {
    const f = await fixture(); const first = await f.create();
    await f.service.adopt(first.destination); await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    await fs.writeFile(path.join(f.source, 'wave.motion3.json'), motion(4));
    const next = await f.create('shared', '2.0.0');
    const pipeline = new SemanticScenePipeline({ resolveAsset: async ref => `file://${await f.resolve(ref)}`, createPreparation: async () => {
      const session = await f.service.createReadSession();
      return {
        prepareSource: async source => {
          const detached = structuredClone(source);
          await materializeResourceMotionDurations(detached, nodeFiles, f.resolve, async (model, key) => (await f.service.resolve(model, 'motion', key, session)).file.durationSeconds);
          await f.service.adopt(next.destination);
          return detached;
        },
        preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, async ref => `file://${await f.resolve(ref)}`, session),
      };
    } });
    const bundle = await pipeline.processDocument(f.document);
    expect(bundle.source.statements[0].params).toMatchObject({ motion: { durationSeconds: 2 } });
    expect(bundle.prepared.live2dPerformances![0].resource.asset.source).toContain('/1.0.0-');
    expect((await f.service.resolve('target.model3.json', 'motion', 'wave')).file.durationSeconds).toBe(4);
  });

  it('preserves model precedence and exact SDK keys, rejects cross-owner fallback and diagnoses same-owner ambiguity', async () => {
    const f = await fixture(); const made = await f.create(); await f.service.adopt(made.destination); await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    await fs.writeFile(path.join(f.project, 'native.motion3.json'), motion(3));
    await fs.writeFile(path.join(f.project, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'target.moc3', Textures: [], Motions: { 'mygo/anon/wave': [{ File: 'native.motion3.json' }] } } }));
    expect(await f.service.resolve('target.model3.json', 'motion', 'wave')).toMatchObject({ external: false, sourceKey: 'mygo/anon/wave', file: { durationSeconds: 3 } });
    expect(await f.service.resolve('target.model3.json', 'motion', 'shared@wave')).toMatchObject({ external: true, file: { durationSeconds: 2 } });
    expect(await f.service.resolve('target.model3.json', 'motion', 'mygo/anon/wave')).toMatchObject({ external: false });
    await f.service.bindModelOwner('target.model3.json', 'unknown');
    await expect(f.service.resolve('target.model3.json', 'motion', 'wave')).rejects.toMatchObject({ code: 'not-found' });
    const doc = made.manifest.performanceResources!;
    made.manifest.performanceResources = { ...doc, entries: [...doc.entries, { ...doc.entries[0], id: 'duplicate' }] };
    await fs.writeFile(path.join(made.destination, 'manifest.v2.json'), JSON.stringify(made.manifest)); await f.service.adopt(made.destination);
    await expect(f.service.resolve('target.model3.json', 'motion', 'shared@anon:wave')).rejects.toMatchObject({ code: 'ambiguous' });
  });

  it('preserves exact whitespace in names and skips malformed curves and expressions', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.source, 'malformed.motion3.json'), JSON.stringify({ Version: 3, Meta: { Duration: 2 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 1] }] }));
    await fs.writeFile(path.join(f.source, 'malformed.exp3.json'), JSON.stringify({ Parameters: [{ Id: 'ParamAngleX', Value: 'invalid' }] }));
    await fs.writeFile(path.join(f.source, 'model.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'target.moc3', Textures: [], Motions: {
      'mygo/anon/wave ': [{ File: 'wave.motion3.json' }], 'mygo/anon/broken': [{ File: 'malformed.motion3.json' }],
    }, Expressions: [{ Name: 'mygo/anon/broken', File: 'malformed.exp3.json' }] } }));
    const made = await f.create();
    expect(made.manifest.performanceResources?.entries.map(entry => entry.name)).toEqual(['wave ']);
    expect(made.diagnostics.map(item => item.code)).toEqual(['invalid-file', 'invalid-file']);
    await f.service.adopt(made.destination);
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    expect(await f.service.resolve('target.model3.json', 'motion', 'wave ')).toMatchObject({ sourceKey: 'mygo/anon/wave ' });
    await expect(f.service.resolve('target.model3.json', 'motion', 'wave')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('rejects escaping paths and file metadata spoofing before adopting a package', async () => {
    const f = await fixture(); const made = await f.create();
    const file = made.manifest.performanceResources!.entries[0].files[0];
    await fs.writeFile(path.join(made.destination, file.file), motion(7));
    await expect(f.service.adopt(made.destination)).rejects.toThrow('metadata disagrees');
    expect((await f.service.readState()).packages).toEqual([]);
  });
  it.skipIf(!process.env.AEON_PERFORMANCE_PACKAGE_LARGE_TEST || !process.env.AEON_CUBISM_TEST_MODEL)('packages the locally configured large model and resolves its catalog without loading every curve', async () => {
    const f = await fixture();
    const started = performance.now();
    const made = await f.service.createFromModel({ model: process.env.AEON_CUBISM_TEST_MODEL!, destination: path.join(f.root, 'large'), id: 'large', name: 'Large model motions', version: '1.0.0' });
    const motions = made.manifest.performanceResources!.entries.filter(entry => entry.kind === 'motion');
    expect(motions.length).toBeGreaterThanOrEqual(7000);
    await f.service.adopt(path.join(f.root, 'large'));
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    const session = await f.service.createReadSession();
    const capabilities = await f.service.listForModel('target.model3.json', session);
    const entry = motions.find(entry => entry.owner === 'mygo/anon')!;
    expect(await f.service.resolve('target.model3.json', 'motion', entry.name, session)).toMatchObject({ sourceKey: entry.sourceKey, external: true });
    expect(capabilities.some(item => item.key === entry.name)).toBe(true);
    const catalogStarted = performance.now();
    const snapshot = await new Live2DPerformanceCatalog(nodeFiles, f.resolve, undefined, f.service).query({ context: new PerformanceSceneContext(f.document), locator: { kind: 'statement', statementId: 'move' } });
    expect(snapshot.packageEntries!.length).toBeGreaterThanOrEqual(motions.length);
    process.stdout.write('Large performance package: ' + JSON.stringify({ motions: motions.length, entries: made.manifest.performanceResources!.entries.length, uniqueFiles: made.uniqueFiles, diagnostics: made.diagnostics.length, invalidExamples: made.diagnostics.filter(item => item.code === 'invalid-file').slice(0, 3), catalogMs: Math.round(performance.now() - catalogStarted), totalMs: Math.round(performance.now() - started) }) + '\n');
  }, 120_000);

});
