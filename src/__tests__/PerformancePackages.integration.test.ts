import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { settingsManager } from '../ui/SettingsStore';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IFileAccess } from '../services/io/IFileAccess';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { modelPerformanceSourceId, performancePackageDraft, type PerformancePackageDraft } from '../services/live2d/PerformancePackageAuthoring';
import { Live2DPerformanceSourceReader } from '../services/live2d/Live2DPerformanceSourceReader';
import { preparePerformancePackages } from '../services/live2d/PerformancePackagePreparation';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { buildTemplateAuthoringPreview, SEMANTIC_BUILTIN_TEMPLATE_PACKAGE } from '../services/template-package';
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
  it('keeps character-specific meanings for a shared model across rename and explicit model rebinding', async () => {
    const f = await fixture();
    const pkg = await f.create(); await f.service.adopt(pkg.destination);
    const wave = pkg.manifest.performanceResources!.entries.find(item => item.sourceKey === 'mygo/anon/wave')!;
    await f.service.saveRolePerformance({ id: 'greeting', characterId: 'renamed', name: '告别', description: '克制地挥手', kind: 'motion', bindings: [
      { model: 'target.model3.json', resource: { kind: 'package', packageId: 'shared', entryId: wave.id } },
    ] });
    await f.service.saveRolePerformance({ id: 'greeting-other', characterId: 'other', name: '招呼', description: '热情地挥手', kind: 'motion', bindings: [
      { model: 'target.model3.json', resource: { kind: 'package', packageId: 'shared', entryId: wave.id } },
    ] });
    const document = structuredClone(f.document);
    document.meta.characters!.push({ id: 'other', name: '另一角色', model: 'target.model3.json' });
    document.meta.characters![0].name = '修改后的名称';
    const query = (target: string) => new Live2DPerformanceCatalog(nodeFiles, f.resolve, undefined, f.service).query({
      context: new PerformanceSceneContext(document), locator: { kind: 'insert-statement', statementIndex: 1, time: 0, target },
    });
    expect((await query('renamed')).packageEntries?.find(item => item.key === 'shared@mygo/anon:wave')?.description).toBe('告别：克制地挥手');
    expect((await query('other')).packageEntries?.find(item => item.key === 'shared@mygo/anon:wave')?.description).toBe('招呼：热情地挥手');
    await fs.writeFile(path.join(f.project, 'outfit.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'model.moc3', Textures: [], Motions: { hello_02: [{ File: 'wave.motion3.json' }] } } }));
    await fs.copyFile(path.join(f.source, 'wave.motion3.json'), path.join(f.project, 'wave.motion3.json'));
    document.meta.characters![0].model = 'outfit.model3.json';
    expect((await query('renamed')).diagnostics.some(item => item.code === 'role-binding-unresolved')).toBe(true);
    const role = (await f.service.readState()).rolePerformances![0];
    await expect(f.service.saveRolePerformance({ ...role, id: 'duplicate', bindings: role.bindings.map(binding => ({ ...binding,
      resource: { ...binding.resource, extension: 'preserved metadata cannot change identity' },
    })) })).rejects.toThrow('另一条表演');
    await f.service.saveRolePerformance({ ...role, bindings: [...role.bindings, { model: 'outfit.model3.json', resource: { kind: 'native', key: 'hello_02' } }] });
    const snapshot = await query('renamed');
    expect(snapshot.entries.find(item => item.identity.key === 'hello_02')?.annotations[0]?.description).toBe('告别：克制地挥手');
    expect(snapshot.diagnostics.some(item => item.code === 'role-binding-unresolved')).toBe(false);
    await fs.writeFile(path.join(f.project, 'wave.motion3.json'), motion(3));
    const changed = await query('renamed');
    expect(changed.diagnostics.some(item => item.code === 'role-binding-unresolved')).toBe(true);
    expect(changed.entries.find(item => item.identity.key === 'hello_02')?.annotations).toEqual([]);
    expect((await f.service.readState()).rolePerformances!.find(item => item.id === 'greeting')!.bindings).toHaveLength(2);
  });

  it('collects independent files into an adopted package without modifying the target model', async () => {
    const f = await fixture();
    const before = await fs.readFile(path.join(f.project, 'target.model3.json'), 'utf8');
    const destination = path.join(f.root, 'standalone');
    const result = await f.service.createFromFiles({ destination, id: 'standalone', name: 'Standalone', owner: 'hero', resources: [
      { reference: path.join(f.source, 'wave.motion3.json'), kind: 'motion', description: 'Greeting' },
      { reference: path.join(f.source, 'missing.motion3.json'), kind: 'motion' },
    ] });
    expect(result.manifest.performanceResources!.entries).toHaveLength(1);
    expect(result.diagnostics).toHaveLength(1);
    await f.service.adopt(destination);
    expect(await f.service.resolve('target.model3.json', 'motion', 'standalone@hero:wave')).toMatchObject({ external: true, description: 'Greeting' });
    expect(await fs.readFile(path.join(f.project, 'target.model3.json'), 'utf8')).toBe(before);
  });

  it('pins locally edited package generations when a newer source is installed', async () => {
    const f = await fixture(); const original = await f.create(); await f.service.adopt(original.destination);
    const wave = original.manifest.performanceResources!.entries[0];
    await f.service.writeDescriptions('shared', { [wave.id]: 'Project meaning' });
    const newer = await f.create('shared', '2.0.0');
    f.catalog.setPackages([{ manifest: newer.manifest, source: { scope: 'user', packageRoot: newer.destination, manifestPath: path.join(newer.destination, 'manifest.v2.json') } }]);
    const session = await f.service.createReadSession();
    expect(session.state.packages[0].version).toBe('1.0.0');
    expect(session.manifests[0].performanceResources!.entries[0].description).toBe('Project meaning');
    expect(session.diagnostics).toHaveLength(1);
    await f.service.adopt(newer.destination);
    expect((await f.service.readState()).packages[0].version).toBe('2.0.0');
    await f.service.restorePackage('shared');
    const restored = await f.service.createReadSession();
    expect(restored.state.packages[0].version).toBe('1.0.0');
    expect(restored.manifests[0].performanceResources!.entries[0].description).toBe('Project meaning');
  });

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

  it('commits the default dialogue template with a missing idle motion and keeps subsequent edits undoable', async () => {
    const f = await fixture();
    await f.service.adopt((await f.create()).destination);
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
      prepareSource: async source => {
        const detached = structuredClone(source);
        await materializeResourceMotionDurations(detached, nodeFiles, f.resolve,
          async (model, key) => (await f.service.resolve(model, 'motion', key)).file.durationSeconds);
        return detached;
      },
      preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve) });
    const store = new DocumentStore();
    const coordinator = new SemanticDocumentCoordinator(store, pipeline, { projectPreparedScene: async () => undefined });
    const authoring = new SemanticAuthoringApplicationService(store, coordinator);
    await coordinator.applyDocument(f.document);
    const combo = SEMANTIC_BUILTIN_TEMPLATE_PACKAGE.manifest.authoringCombos!.find(item => item.id === 'dialogue_push')!;
    const preview = buildTemplateAuthoringPreview(combo, {
      anchorTime: 3, correlationId: 'missing-idle', scope: { kind: 'character', charId: 'renamed' },
    })!;

    const receipt = await authoring.author(preview.intent);
    const saved = store.getCurrentSceneDocumentSnapshot()!;
    expect(saved.statements).toHaveLength(2);
    const dialogue = saved.statements.find(statement => statement.id === receipt.createdStatementIds[0])!;
    expect(dialogue.companions).toEqual([expect.objectContaining({ type: 'characterPerformance',
      params: { target: 'renamed', motion: { kind: 'resource', key: 'idle', durationSeconds: 1 } },
    })]);
    const reopened = await pipeline.processRawJson(JSON.stringify(saved));
    expect(reopened.source).toEqual(saved);
    expect(reopened.prepared.live2dPerformances).toHaveLength(2);
    expect(reopened.prepared.actions.filter(action => action.source.statementId === dialogue.id).map(action => action.action))
      .not.toContain('playMotion');

    await authoring.author({ ...preview.intent, correlationId: 'next-dialogue' });
    expect(store.getCurrentSceneDocumentSnapshot()!.statements).toHaveLength(3);
    expect(await authoring.undo()).toBe(true);
    expect(store.getCurrentSceneDocumentSnapshot()).toEqual(saved);
    expect(await authoring.redo()).toBe(true);
    expect(store.getCurrentSceneDocumentSnapshot()!.statements).toHaveLength(3);

    await fs.writeFile(path.join(f.project, 'idle.motion3.json'), motion());
    await fs.writeFile(path.join(f.project, 'target.model3.json'), JSON.stringify({ Version: 3,
      FileReferences: { Moc: 'target.moc3', Textures: [], Motions: { idle: [{ File: 'idle.motion3.json' }] } },
    }));
    const recovered = await pipeline.processRawJson(JSON.stringify(saved));
    expect(recovered.prepared.actions.filter(action => action.source.statementId === dialogue.id))
      .toContainEqual(expect.objectContaining({ action: 'playMotion',
        params: expect.objectContaining({ motion: expect.objectContaining({ key: 'idle', durationSeconds: 2 }) }),
      }));
  });

  it('rejects preparation from another project instead of treating it as an unavailable resource', async () => {
    const f = await fixture();
    await f.service.adopt((await f.create()).destination);
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    const session = { ...await f.service.createReadSession(), projectRoot: path.join(f.root, 'other-project') };
    const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
      preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve, session) });
    await expect(pipeline.processDocument(f.document)).rejects.toMatchObject({ code: 'stale-session' });
  });

  it.each(['missing', 'ambiguous', 'incompatible', 'unreadable', 'invalid-key'] as const)(
    'keeps source editable and prepares healthy peers when a performance is %s', async failure => {
      const f = await fixture();
      const made = await f.create();
      if (failure === 'ambiguous') {
        const resources = made.manifest.performanceResources!;
        const entry = resources.entries.find(item => item.kind === 'motion')!;
        made.manifest.performanceResources = { ...resources, entries: [...resources.entries, { ...entry, id: 'duplicate' }] };
        await fs.writeFile(path.join(made.destination, 'manifest.v2.json'), JSON.stringify(made.manifest));
      }
      await f.service.adopt(made.destination);
      await f.service.bindModelOwner('target.model3.json', 'mygo/soyo');
      // This owner has a healthy motion; the expression is explicitly borrowed.
      f.document.statements[0].params = { target: 'renamed', motion: { kind: 'resource', key: 'wave' }, expression: 'anon:smile' };
      let key = 'idle';
      let model = 'target.model3.json';
      if (failure === 'ambiguous') key = 'anon:wave';
      if (failure === 'invalid-key') key = 'removed/native/key';
      if (failure === 'incompatible') {
        model = 'legacy.model.json'; key = 'soyo:wave';
        await fs.writeFile(path.join(f.project, model), JSON.stringify({ model: 'legacy.moc', textures: [] }));
      }
      if (failure === 'unreadable') {
        await fs.writeFile(path.join(f.project, model), JSON.stringify({ Version: 3,
          FileReferences: { Moc: 'target.moc3', Textures: [], Motions: { idle: [{ File: 'missing.motion3.json' }] } },
        }));
      }
      f.document.meta.characters!.push({ id: 'broken', name: 'Broken', model });
      f.document.statements.unshift({ id: 'broken-performance', type: 'characterPerformance', time: 0,
        params: { target: 'broken', motion: { kind: 'resource', key, durationSeconds: 3 }, expression: 'missing' } });
      const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
        preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, f.resolve) });

      const bundle = await pipeline.processDocument(f.document);

      expect(bundle.source.statements[0]).toEqual(f.document.statements[0]);
      expect(bundle.compiled.actions.filter(action => action.source.statementId === 'broken-performance')).toHaveLength(2);
      expect(bundle.prepared.actions.filter(action => action.source.statementId === 'broken-performance')).toEqual([]);
      expect(bundle.prepared.live2dPerformances).toHaveLength(2);
      expect(bundle.prepared.live2dMotionSelections).toHaveLength(1);
      expect(bundle.prepared.durationSeconds).toBe(bundle.compiled.durationSeconds);
    },
  );

  it.each(['no-parameters', 'unavailable-uri', 'empty-uri'] as const)(
    'skips an unusable external motion (%s) while retaining its playable expression', async failure => {
      const f = await fixture();
      await f.service.adopt((await f.create()).destination);
      await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
      if (failure === 'no-parameters') {
        const session = await f.service.createReadSession();
        const manifest = structuredClone(session.manifests[0]);
        const resources = manifest.performanceResources!;
        manifest.performanceResources = { ...resources, entries: resources.entries.map(entry => entry.kind === 'motion'
          ? { ...entry, files: entry.files.map(file => ({ ...file, parameterIds: [] })) } : entry) };
        await fs.writeFile(path.join(f.project, session.state.packages[0].manifest), JSON.stringify(manifest));
      }
      const selection = await f.service.resolve('target.model3.json', 'motion', 'wave');
      const pipeline = new SemanticScenePipeline({ resolveAsset: f.resolve,
        preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, async reference => {
          if (reference === selection.reference) {
            if (failure === 'unavailable-uri') throw new Error('Asset unavailable');
            if (failure === 'empty-uri') return '  ';
          }
          return f.resolve(reference);
        }) });

      const bundle = await pipeline.processDocument(f.document);

      expect(bundle.source).toEqual(f.document);
      expect(bundle.prepared.actions.map(action => action.action)).toEqual(['setExpression']);
      expect(bundle.prepared.live2dPerformances).toHaveLength(1);
      expect(bundle.prepared.live2dMotionSelections).toEqual([]);
    },
  );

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
    expect((await capabilities.queryAt(query)).motions).toEqual([
      expect.objectContaining({ key: 'wave', description: '礼貌地挥手', source: 'package', owner: 'mygo/anon', packageName: 'shared' }),
    ]);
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

describe('atomic package authoring', () => {
  async function draftFixture() {
    const f = await fixture();
    const read = await new Live2DPerformanceSourceReader(nodeFiles, f.resolve).read(path.join(f.source, 'model.model3.json'));
    const selected = read.entries.filter(entry => entry.identity.key !== 'mygo/anon/missing');
    const draft: PerformancePackageDraft = {
      id: 'authored', name: 'Authored actions',
      roles: [{ name: '爱音' }, { name: 'soyo' }, { name: 'empty' }],
      entries: selected.map((source, index) => ({
        id: `entry-${index}`, kind: source.identity.kind, sourceKey: source.identity.key,
        owner: source.identity.key.includes('/soyo/') ? 'soyo' : '爱音', description: `Meaning ${index}`,
        source: { kind: 'model', model: path.join(f.source, 'model.model3.json'), resourceId: modelPerformanceSourceId(source) },
      })),
    };
    return { ...f, draft };
  }

  it.each([
    ['cubism3-expression', undefined], ['cubism3-expression', null], ['cubism3-expression', []],
    ['cubism2-expression', undefined], ['cubism2-expression', null], ['cubism2-expression', []],
  ] as const)('saves and reopens a default %s with %j parameters without changing its file', async (format, parameters) => {
    const f = await fixture();
    const modern = format === 'cubism3-expression';
    const text = JSON.stringify(modern
      ? { Type: 'Live2D Expression', FadeInTime: 0.25, FadeOutTime: 0.5, Parameters: parameters }
      : { type: 'Live2D Expression', fade_in: 250, fade_out: 500, params: parameters });
    const model = path.join(f.source, modern ? 'model.model3.json' : 'model.json');
    const expressionFile = modern ? 'default.exp3.json' : 'default.exp.json';
    await fs.writeFile(path.join(f.source, expressionFile), text);
    await fs.writeFile(model, JSON.stringify(modern
      ? { Version: 3, FileReferences: { Moc: 'model.moc3', Textures: [], Expressions: [{ Name: 'anon/default', File: expressionFile }] } }
      : { model: 'model.moc', textures: [], expressions: [{ name: 'anon/default', file: expressionFile }] }));
    const source = (await new Live2DPerformanceSourceReader(nodeFiles, f.resolve).read(model)).entries[0];
    const saved = await f.service.savePackage({
      id: 'defaults', name: 'Default expressions', roles: [{ name: 'anon' }],
      entries: [{ id: 'default', kind: 'expression', sourceKey: source.identity.key, owner: 'anon',
        source: { kind: 'model', model, resourceId: modelPerformanceSourceId(source) },
      }],
    });
    expect(saved.performanceResources?.entries).toMatchObject([{ id: 'default', kind: 'expression', sourceKey: 'anon/default',
      name: 'default', files: [{ format, parameterIds: [], fadeInSeconds: 0.25, fadeOutSeconds: 0.5 }],
    }]);
    await fs.rm(f.source, { recursive: true });
    const session = await f.service.createReadSession();
    const reopened = await f.service.savePackage(performancePackageDraft(session.manifests[0], session.state.packages[0].manifest));
    expect(reopened.performanceResources).toEqual(saved.performanceResources);
    const state = await f.service.readState();
    const packageRoot = path.dirname(path.join(f.project, state.packages[0].manifest));
    expect(await fs.readFile(path.join(packageRoot, reopened.performanceResources!.entries[0].files[0].file), 'utf8')).toBe(text);
  });

  it('deduplicates shared files, retains empty roles and remains playable after removing all source models', async () => {
    const f = await draftFixture();
    const sourceBefore = await fs.readFile(path.join(f.source, 'model.model3.json'), 'utf8');
    const saved = await f.service.savePackage(f.draft);
    expect(saved.performanceResources?.entries).toHaveLength(3);
    expect(saved.assets?.index).toHaveLength(2);
    expect(saved.performanceResources?.roles).toEqual(f.draft.roles);
    expect(saved.performanceResources?.entries[0].files[0].fadeInSeconds).toBe(0.2);
    expect(await fs.readFile(path.join(f.source, 'model.model3.json'), 'utf8')).toBe(sourceBefore);
    await fs.rm(f.source, { recursive: true });
    const session = await f.service.createReadSession();
    const reference = session.state.packages[0].manifest;
    const edit = performancePackageDraft(session.manifests[0], reference);
    const edited = await f.service.savePackage({ ...edit, name: 'Edited actions', entries: edit.entries.map(entry => ({ ...entry, description: 'Revised meaning' })) });
    expect(edited.performanceResources?.entries.map(entry => entry.id)).toEqual(saved.performanceResources?.entries.map(entry => entry.id));
    expect(edited.performanceResources?.roles).toEqual(f.draft.roles);
    expect((await f.service.readState()).packages[0].previous?.manifest).toBe(reference);
    const selected = await f.service.resolve('target.model3.json', 'motion', 'authored@爱音:wave');
    expect(selected).toMatchObject({ external: true, sourceKey: 'mygo/anon/wave', description: 'Revised meaning' });
    await expect(fs.access(path.join(f.project, selected.reference))).resolves.toBeUndefined();
  });

  it('collects selected resources from several models without conflating roles or duplicate source keys', async () => {
    const f = await draftFixture();
    const second = path.join(f.root, 'second.model3.json');
    await fs.writeFile(second, JSON.stringify({ Version: 3, FileReferences: { Motions: { 'anon/point': [{ File: 'source/wave.motion3.json', FadeOutTime: 0.45 }] } } }));
    const source = (await new Live2DPerformanceSourceReader(nodeFiles, f.resolve).read(second)).entries[0];
    const saved = await f.service.savePackage({ ...f.draft, entries: [...f.draft.entries, {
      id: 'second', kind: 'motion', sourceKey: source.identity.key, owner: '爱音',
      source: { kind: 'model', model: second, resourceId: modelPerformanceSourceId(source) },
    }, { ...f.draft.entries[0], id: 'borrowed', owner: 'empty' }] });
    expect(saved.performanceResources?.entries).toHaveLength(5);
    expect(saved.assets?.index).toHaveLength(2);
    expect(saved.performanceResources?.entries.find(entry => entry.id === 'second')?.files[0].fadeOutSeconds).toBe(0.45);
    expect((await f.service.resolve('target.model3.json', 'motion', 'authored@empty:wave')).sourceKey).toBe('mygo/anon/wave');
    expect((await f.service.resolve('target.model3.json', 'motion', 'authored@爱音:point')).sourceKey).toBe('anon/point');
  });

  it('keeps the previous generation when a selected file or the final configuration write fails', async () => {
    const f = await draftFixture(); await f.service.savePackage(f.draft);
    const session = await f.service.createReadSession();
    const baseline = await f.service.readState();
    const edit = performancePackageDraft(session.manifests[0], baseline.packages[0].manifest);
    const broken = f.draft.entries[0];
    await fs.unlink(path.join(f.source, 'wave.motion3.json'));
    await expect(f.service.savePackage({ ...edit, roles: [...edit.roles, { name: 'new' }], entries: [...edit.entries, { ...broken, id: 'missing', owner: 'new' }] })).rejects.toThrow();
    expect(await f.service.readState()).toEqual(baseline);
    const replace = vi.spyOn(nodeFiles, 'replaceFile');
    replace.mockImplementationOnce((source, target) => fs.rename(source, target));
    replace.mockRejectedValueOnce(new Error('configuration write failed'));
    await expect(f.service.savePackage({ ...edit, entries: edit.entries.map(entry => ({ ...entry, description: 'Failed publication' })) })).rejects.toThrow();
    replace.mockRestore();
    expect(await f.service.readState()).toEqual(baseline);
    expect((await f.service.resolve('target.model3.json', 'motion', 'authored@爱音:wave')).description).toBe('Meaning 0');
    await f.service.savePackage({ ...edit, entries: edit.entries.map(entry => ({ ...entry, description: 'Retry succeeds' })) });
    expect((await f.service.createReadSession()).manifests[0].performanceResources?.entries[0].description).toBe('Retry succeeds');
  });

  it('rejects stale drafts and same-role leaf collisions before changing the adopted package', async () => {
    const f = await draftFixture(); await f.service.savePackage(f.draft);
    const session = await f.service.createReadSession();
    const edit = performancePackageDraft(session.manifests[0], session.state.packages[0].manifest);
    await expect(f.service.savePackage({ ...edit, entries: edit.entries.map(entry => ({ ...entry, owner: '爱音' })) })).rejects.toThrow();
    expect((await f.service.readState()).packages[0].manifest).toBe(edit.baseManifest);
    await f.service.savePackage({ ...edit, name: 'New revision' });
    await expect(f.service.savePackage({ ...edit, name: 'Stale revision' })).rejects.toThrow();
    expect((await f.service.createReadSession()).manifests[0].template.name).toBe('New revision');
  });

  it('normalizes Unity numeric Cubism 3 expression blends on save and still rejects invalid blend values', async () => {
    const f = await fixture();
    const unityExpression = JSON.stringify({
      Type: 'Live2D Expression',
      FadeInTime: 0.5,
      FadeOutTime: 1,
      Parameters: [
        { Id: 'ParamAngleX', Value: 5, Blend: 0 },
        { Id: 'ParamEyeLSmile', Value: 1, Blend: 1 },
        { Id: 'ParamEyeLOpen', Value: 0, Blend: 2 },
      ],
    });
    const invalidExpression = JSON.stringify({
      Type: 'Live2D Expression',
      Parameters: [{ Id: 'ParamEyeLOpen', Value: 0, Blend: 3 }],
    });
    const model = path.join(f.source, 'unity.model3.json');
    await fs.writeFile(path.join(f.source, 'unity.exp3.json'), unityExpression);
    await fs.writeFile(path.join(f.source, 'invalid.exp3.json'), invalidExpression);
    await fs.writeFile(model, JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'model.moc3',
        Textures: [],
        Expressions: [
          { Name: 'mygo/anon/exp_smile03', File: 'unity.exp3.json' },
          { Name: 'mygo/anon/exp_invalid', File: 'invalid.exp3.json' },
        ],
      },
    }));
    const entries = (await new Live2DPerformanceSourceReader(nodeFiles, f.resolve).read(model)).entries;
    const validSource = entries.find(entry => entry.identity.key === 'mygo/anon/exp_smile03')!;
    const invalidSource = entries.find(entry => entry.identity.key === 'mygo/anon/exp_invalid')!;

    const saved = await f.service.savePackage({
      id: 'unity-exp',
      name: 'Unity expressions',
      roles: [{ name: 'anon' }],
      entries: [{
        id: 'smile03',
        kind: 'expression',
        sourceKey: validSource.identity.key,
        owner: 'anon',
        source: { kind: 'model', model, resourceId: modelPerformanceSourceId(validSource) },
      }],
    });
    const state = await f.service.readState();
    const packageRoot = path.dirname(path.join(f.project, state.packages[0].manifest));
    const storedText = await fs.readFile(path.join(packageRoot, saved.performanceResources!.entries[0].files[0].file), 'utf8');
    expect(JSON.parse(storedText).Parameters.map((item: { Blend: unknown }) => item.Blend)).toEqual(['Overwrite', 'Add', 'Multiply']);

    const session = await f.service.createReadSession();
    const reopened = await f.service.savePackage(performancePackageDraft(session.manifests[0], session.state.packages[0].manifest));
    expect(reopened.performanceResources).toEqual(saved.performanceResources);

    const fromFiles = await f.service.createFromFiles({
      destination: path.join(f.root, 'from-files'),
      id: 'unity-files',
      name: 'Unity files',
      resources: [{ kind: 'expression', reference: path.join(f.source, 'unity.exp3.json') }],
    });
    const fromFilesText = await fs.readFile(path.join(f.root, 'from-files', fromFiles.manifest.performanceResources!.entries[0].files[0].file), 'utf8');
    expect(JSON.parse(fromFilesText).Parameters.map((item: { Blend: unknown }) => item.Blend)).toEqual(['Overwrite', 'Add', 'Multiply']);

    const legacyRoot = path.join(f.root, 'legacy-unity');
    const oldHash = createHash('sha256').update(unityExpression).digest('hex');
    const oldFile = `resources/${oldHash}.exp3.json`;
    await fs.mkdir(path.join(legacyRoot, 'resources'), { recursive: true });
    await fs.writeFile(path.join(legacyRoot, oldFile), unityExpression);
    await fs.writeFile(path.join(legacyRoot, 'manifest.v2.json'), JSON.stringify({
      manifestSchemaVersion: 2,
      template: { id: 'legacy-unity', name: 'Legacy Unity', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      assets: { index: [{ id: oldFile, path: oldFile }] },
      performanceResources: {
        schemaVersion: 1,
        entries: [{
          id: 'expression:legacy',
          kind: 'expression',
          name: 'smile03',
          sourceKey: 'mygo/anon/exp_smile03',
          files: [{ file: oldFile, format: 'cubism3-expression', parameterIds: ['ParamAngleX', 'ParamEyeLSmile', 'ParamEyeLOpen'], fadeInSeconds: 0.5, fadeOutSeconds: 1 }],
        }],
      },
    }));
    const adoptedState = await f.service.adopt(legacyRoot);
    const adoptedManifestPath = adoptedState.packages.find(pkg => pkg.id === 'legacy-unity')!.manifest;
    const adoptedManifest = JSON.parse(await fs.readFile(path.join(f.project, adoptedManifestPath), 'utf8'));
    const adoptedFile = adoptedManifest.performanceResources.entries[0].files[0].file as string;
    const adoptedBytes = await fs.readFile(path.join(f.project, path.dirname(adoptedManifestPath), adoptedFile));
    const expectedHash = createHash('sha256').update(adoptedBytes).digest('hex');
    expect(adoptedFile).toBe(`resources/${expectedHash}.exp3.json`);
    expect(adoptedFile).not.toBe(oldFile);
    expect(adoptedManifest.assets.index.map((asset: { path: string }) => asset.path)).toEqual([adoptedFile]);
    expect(JSON.parse(adoptedBytes.toString('utf8')).Parameters.map((item: { Blend: unknown }) => item.Blend)).toEqual(['Overwrite', 'Add', 'Multiply']);

    await expect(f.service.savePackage({
      id: 'unity-invalid',
      name: 'Invalid expression',
      roles: [{ name: 'anon' }],
      entries: [{
        id: 'broken',
        kind: 'expression',
        sourceKey: invalidSource.identity.key,
        owner: 'anon',
        source: { kind: 'model', model, resourceId: modelPerformanceSourceId(invalidSource) },
      }],
    })).rejects.toThrow('Invalid expression blend');

    settingsManager.set('autoConvertUnityExpressionBlend', false);
    try {
      await expect(f.service.savePackage({
        id: 'unity-disabled',
        name: 'Disabled expression',
        roles: [{ name: 'anon' }],
        entries: [{
          id: 'unity-off',
          kind: 'expression',
          sourceKey: validSource.identity.key,
          owner: 'anon',
          source: { kind: 'model', model, resourceId: modelPerformanceSourceId(validSource) },
        }],
      })).rejects.toThrow('Invalid expression blend');
    } finally {
      settingsManager.set('autoConvertUnityExpressionBlend', true);
    }
  });
});

describe('cross-project shared performance packages', () => {
  async function sharedFixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-performance-packages-')); roots.push(root);
    const libraryRoot = path.join(root, 'user-data'); await fs.mkdir(libraryRoot, { recursive: true });
    const projectA = path.join(root, 'project-a'); await fs.mkdir(projectA);
    const projectB = path.join(root, 'project-b'); await fs.mkdir(projectB);
    const source = path.join(root, 'source'); await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'wave.motion3.json'), motion(2));
    await fs.writeFile(path.join(source, 'smile.exp3.json'), expression);
    const sourceModel = path.join(source, 'model.model3.json');
    await fs.writeFile(sourceModel, JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'model.moc3',
        Textures: [],
        Motions: { 'mygo/anon/wave': [{ File: 'wave.motion3.json', FadeInTime: 0.25 }] },
        Expressions: [{ Name: 'mygo/anon/smile', File: 'smile.exp3.json' }],
      },
    }));
    await fs.writeFile(path.join(projectA, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'a.moc3', Textures: [] } }));
    await fs.writeFile(path.join(projectB, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Moc: 'b.moc3', Textures: [] } }));
    let currentProject: string | null = projectA;
    const resolve = async (reference: string) => {
      if (path.isAbsolute(reference)) return reference;
      if (!currentProject) throw new Error('No active project');
      return path.join(currentProject, reference);
    };
    const catalog = new TemplatePackageCatalog();
    const service = new PerformancePackageService(nodeFiles, {
      getProjectRoot: () => currentProject,
      getLibraryRoot: async () => libraryRoot,
      resolveForRead: resolve,
      catalog,
    });
    const read = await new Live2DPerformanceSourceReader(nodeFiles, resolve).read(sourceModel);
    const draft: PerformancePackageDraft = {
      id: 'shared-actions',
      name: 'Shared actions',
      roles: [{ name: 'anon' }],
      entries: read.entries.map((entry, index) => ({
        id: `entry-${index}`,
        kind: entry.identity.kind,
        sourceKey: entry.identity.key,
        owner: 'anon',
        description: `Meaning ${index}`,
        source: { kind: 'model', model: sourceModel, resourceId: modelPerformanceSourceId(entry) },
      })),
    };
    const setProject = (next: string | null) => { currentProject = next; };
    return { root, libraryRoot, projectA, projectB, source, sourceModel, catalog, service, resolve, draft, setProject };
  }

  it('shares created packages across projects, materializes on scene use, survives library removal, and auto-syncs edits', async () => {
    const f = await sharedFixture();
    // Create package in Project A -> saved in shared library.
    const created = await f.service.savePackage(f.draft);
    expect(created.template.version).toBe('1.0.0');
    expect(await nodeFiles.exists(path.join(f.libraryRoot, 'templates', 'shared-actions', 'manifest.v2.json'))).toBe(true);
    // Not eagerly copied into Project A until actually used in a scene.
    expect((await f.service.readState(f.projectA)).packages).toEqual([]);

    // Switch to Project B -> immediately visible and selectable without manual adoption.
    f.setProject(f.projectB);
    const sessionB = await f.service.createReadSession();
    expect(sessionB.manifests.map(item => item.template.id)).toEqual(['shared-actions']);
    expect(await f.service.listForModel('target.model3.json', sessionB)).toContainEqual(
      expect.objectContaining({ key: 'shared-actions@anon:wave', description: 'Meaning 0' }),
    );
    const docB: CurrentSceneDocument = {
      schemaVersion: 5,
      sceneId: 'scene-b',
      meta: { title: 'Scene B', characters: [{ id: 'hero', name: 'anon', model: 'target.model3.json' }] },
      statements: [{
        id: 'act',
        type: 'characterPerformance',
        time: 0,
        params: { target: 'hero', motion: { kind: 'resource', key: 'shared-actions@anon:wave' }, expression: 'shared-actions@anon:smile' },
      }],
    };
    const pipelineB = new SemanticScenePipeline({
      resolveAsset: async ref => `file://${await f.resolve(ref)}`,
      preparePerformances: (source, prepared) => preparePerformancePackages(f.service, source, prepared, async ref => `file://${await f.resolve(ref)}`),
    });
    const preparedB = await pipelineB.processDocument(docB);
    expect(preparedB.prepared.live2dPerformances).toHaveLength(2);
    expect(preparedB.prepared.live2dPerformances?.every(item => item.resource.asset.source.startsWith('template/performance-packages/shared-actions/'))).toBe(true);
    expect((await f.service.readState(f.projectB)).packages).toHaveLength(1);

    // Edit in Project A (or without a project) -> bumps version to 1.0.1 -> Project B automatically upgrades.
    f.setProject(null);
    const homeSession = await f.service.createReadSession();
    const homePkg = homeSession.packages![0];
    const edit = performancePackageDraft(homePkg.manifest, homePkg.revision);
    const updated = await f.service.savePackage({
      ...edit,
      entries: edit.entries.map(entry => entry.kind === 'motion' ? { ...entry, description: 'Updated across projects' } : entry),
    });
    expect(updated.template.version).toBe('1.0.1');

    f.setProject(f.projectB);
    const upgradedB = await f.service.createReadSession();
    expect(upgradedB.state.packages[0].version).toBe('1.0.1');
    expect(upgradedB.state.packages[0].previous?.version).toBe('1.0.0');
    expect((await f.service.resolve('target.model3.json', 'motion', 'shared-actions@anon:wave', upgradedB)).description).toBe('Updated across projects');

    // Remove the entire shared library and source models -> Project B stays playable from its materialized copy.
    await fs.rm(f.libraryRoot, { recursive: true, force: true });
    await fs.rm(f.source, { recursive: true, force: true });
    const portableB = await pipelineB.processDocument(docB);
    expect(portableB.prepared.live2dPerformances).toHaveLength(2);
    const resolvedAfterDelete = await f.service.resolve('target.model3.json', 'motion', 'shared-actions@anon:wave');
    expect(await fs.readFile(await f.resolve(resolvedAfterDelete.reference), 'utf8')).toBe(motion(2));
  });

  it('disables a shared package only in the current project and imports folders into the shared library', async () => {
    const f = await sharedFixture();
    const folder = path.join(f.root, 'external-pack');
    await f.service.createFromModel({ model: f.sourceModel, destination: folder, id: 'imported-pack', name: 'Imported', version: '1.0.0' });
    await f.service.importPackage(folder);
    await fs.rm(folder, { recursive: true, force: true });

    // Available in Project A and Project B.
    expect((await f.service.createReadSession()).manifests.map(item => item.template.id)).toEqual(['imported-pack']);
    await f.service.removePackage('imported-pack', { disableShared: true });
    expect((await f.service.createReadSession()).manifests).toEqual([]);
    expect((await f.service.createReadSession()).disabledLibraryPackages?.map(item => item.id)).toEqual(['imported-pack']);

    // Still active in Project B.
    f.setProject(f.projectB);
    expect((await f.service.createReadSession()).manifests.map(item => item.template.id)).toEqual(['imported-pack']);

    // Re-enabling in Project A restores access.
    f.setProject(f.projectA);
    await f.service.enablePackage('imported-pack');
    expect((await f.service.createReadSession()).manifests.map(item => item.template.id)).toEqual(['imported-pack']);
  });

  it('allows saving public-only packages, removes cleared optional fields on re-save, surfaces packageName, and notifies bindModelOwner subscribers', async () => {
    const f = await sharedFixture();
    await expect(f.service.savePackage({
      id: 'empty-pack', name: 'Empty', roles: [], entries: [],
    })).rejects.toThrow();

    const publicDraft: PerformancePackageDraft = {
      id: 'public-only',
      name: '公共日常动作',
      roles: [],
      entries: f.draft.entries.map(entry => ({ ...entry, owner: undefined })),
    };
    const saved = await f.service.savePackage(publicDraft);
    expect(saved.performanceResources?.roles).toEqual([]);
    expect(saved.performanceResources?.entries.every(entry => entry.owner === undefined)).toBe(true);

    // Clearing description removes the field instead of resurrecting stale values from original.
    const afterSaveSession = await f.service.createReadSession();
    const savedPkg = afterSaveSession.packages!.find(item => item.id === 'public-only')!;
    const clearedDraft = performancePackageDraft(savedPkg.manifest, savedPkg.revision);
    const resaved = await f.service.savePackage({
      ...clearedDraft,
      entries: clearedDraft.entries.map(entry => ({ ...entry, owner: undefined, description: '' })),
    });
    expect(resaved.performanceResources?.entries.every(entry => !('description' in entry) && !('owner' in entry))).toBe(true);

    // Human-readable packageName flows through listForModel, resolve, and Live2DPerformanceCatalog.
    const listed = await f.service.listForModel('target.model3.json');
    expect(listed).toContainEqual(expect.objectContaining({
      key: 'wave', namespace: 'public-only', packageName: '公共日常动作',
    }));
    const resolved = await f.service.resolve('target.model3.json', 'motion', 'wave');
    expect(resolved.packageName).toBe('公共日常动作');

    // bindModelOwner persists, rejects invalid role chars, bumps revision, and invalidates catalog revision.
    await expect(f.service.bindModelOwner('target.model3.json', 'bad:role')).rejects.toThrow();
    const revisions: number[] = [];
    const unsubscribe = f.service.subscribe(() => revisions.push(f.service.getRevision()));
    const beforeRev = f.service.getRevision();
    const catalog = new Live2DPerformanceCatalog(nodeFiles, f.resolve, undefined, f.service);
    const doc: CurrentSceneDocument = {
      schemaVersion: 5, sceneId: 'bind-check',
      meta: { title: 'Bind', characters: [{ id: 'hero', name: 'Hero', model: 'target.model3.json' }] },
      statements: [{ id: 'act', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } }],
    };
    const beforeSnap = await catalog.query({ context: new PerformanceSceneContext(doc), locator: { kind: 'statement', statementId: 'act' } });
    await f.service.bindModelOwner('target.model3.json', 'anon');
    unsubscribe();
    expect(f.service.getRevision()).toBeGreaterThan(beforeRev);
    expect(revisions.length).toBeGreaterThanOrEqual(1);
    const afterSnap = await catalog.query({ context: new PerformanceSceneContext(doc), locator: { kind: 'statement', statementId: 'act' } });
    expect(afterSnap.modelOwners?.['target.model3.json']).toBe('anon');
    expect(afterSnap.revision).not.toBe(beforeSnap.revision);
  });

  it('scopes AI Enhancement capabilities by character role, deduplicates package vs native keys, and bounds prompt size', async () => {
    const f = await sharedFixture();
    const { serializeScopedPerformanceCatalogForPrompt } = await import('../services/ai-authoring/EnhancementPrompts');
    const sourceModel = f.sourceModel;
    await fs.writeFile(sourceModel, JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'model.moc3',
        Textures: [],
        Motions: {
          'mygo/anon/wave': [{ File: 'wave.motion3.json' }],
          'mygo/soyo/bow': [{ File: 'wave.motion3.json' }],
          'common/clap': [{ File: 'wave.motion3.json' }],
          'native_only': [{ File: 'wave.motion3.json' }],
        },
      },
    }));
    const read = await new Live2DPerformanceSourceReader(nodeFiles, f.resolve).read(sourceModel);
    const find = (key: string) => read.entries.find(item => item.identity.key === key)!;
    await f.service.savePackage({
      id: 'curated',
      name: '精选日常动作',
      roles: [{ name: 'mygo/anon' }, { name: 'mygo/soyo' }],
      entries: [
        { id: 'anon-wave', kind: 'motion', sourceKey: 'mygo/anon/wave', owner: 'mygo/anon', description: '开心挥手打招呼', source: { kind: 'model', model: sourceModel, resourceId: modelPerformanceSourceId(find('mygo/anon/wave')) } },
        { id: 'soyo-bow', kind: 'motion', sourceKey: 'mygo/soyo/bow', owner: 'mygo/soyo', description: '礼貌鞠躬', source: { kind: 'model', model: sourceModel, resourceId: modelPerformanceSourceId(find('mygo/soyo/bow')) } },
        { id: 'pub-clap', kind: 'motion', sourceKey: 'common/clap', owner: undefined, description: '鼓掌叫好', source: { kind: 'model', model: sourceModel, resourceId: modelPerformanceSourceId(find('common/clap')) } },
      ],
    });
    // target model also declares the native source key + an uncovered native key.
    await fs.writeFile(path.join(f.projectA, 'target.model3.json'), JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'a.moc3',
        Textures: [],
        Motions: {
          'mygo/anon/wave': [{ File: 'wave.motion3.json' }],
          'native_only': [{ File: 'wave.motion3.json' }],
        },
      },
    }));
    await f.service.bindModelOwner('target.model3.json', 'mygo/anon');
    const doc: CurrentSceneDocument = {
      schemaVersion: 5, sceneId: 'ai-scope',
      meta: { title: 'AI', characters: [{ id: 'anon', name: '爱音', model: 'target.model3.json' }] },
      statements: [{ id: 'act', type: 'characterPerformance', time: 0, params: { target: 'anon', motion: '' } }],
    };
    const catalog = new Live2DPerformanceCatalog(nodeFiles, f.resolve, undefined, f.service);
    const port = createModelCapabilityPort(catalog);
    const queried = await port.queryAt({ document: doc, locator: { kind: 'statement', statementId: 'act' } });
    // Includes anon's curated package entry + public entry + uncovered native_only;
    // excludes unrelated role (soyo-bow) and deduplicates raw native mygo/anon/wave.
    expect(queried.motions.map(item => item.key)).toEqual(['curated@mygo/anon:wave', 'clap', 'native_only']);
    expect(queried.motions[0]).toMatchObject({ source: 'package', owner: 'mygo/anon', packageName: '精选日常动作', description: '开心挥手打招呼' });
    expect(queried.motions[1]).toMatchObject({ source: 'package', packageName: '精选日常动作', description: '鼓掌叫好' });
    expect(queried.motions[2]).toMatchObject({ source: 'native' });

    // Bounded prompt serializer keeps described package entries ahead of thousands of undescribed native motions.
    const hugePromptJson = serializeScopedPerformanceCatalogForPrompt({
      version: 2,
      revision: 'rev',
      lookAtTargets: ['anon'],
      reactionTargets: ['anon'],
      diagnostics: [],
      groups: [{
        characterId: 'anon',
        name: '爱音',
        model: 'target.model3.json',
        status: 'ready',
        fieldLevelDegrade: false,
        lines: [],
        ranges: [],
        motions: [
          ...Array.from({ length: 1500 }, (_, i) => ({ key: `raw/motion_${i}`, source: 'native' as const })),
          { key: 'curated@anon:wave', description: '开心挥手', source: 'package' as const, owner: 'anon', packageName: '精选日常动作' },
        ],
        expressions: [],
      }],
    }, 4096);
    expect(new TextEncoder().encode(hugePromptJson).byteLength).toBeLessThanOrEqual(4096);
    const parsed = JSON.parse(hugePromptJson);
    expect(parsed.truncated).toBe(true);
    expect(parsed.groups[0].motions[0]).toMatchObject({ key: 'curated@anon:wave', description: '开心挥手' });
    expect(parsed.groups[0].omittedMotions).toBeGreaterThan(0);
  });

  it('keeps unrelated bare native motions, canonical native prefixes, and flat roles under hierarchical modelOwners in AI Enhancement', async () => {
    const { ownerMatchesTarget } = await import('../services/ai-authoring/ModelCapabilityPort');
    expect(ownerMatchesTarget('anon', 'mygo/anon')).toBe(true);
    expect(ownerMatchesTarget('mygo/anon', 'anon')).toBe(true);
    expect(ownerMatchesTarget('bandA/anon', 'bandB/anon')).toBe(false);

    const f = await sharedFixture();
    await fs.writeFile(f.sourceModel, JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'model.moc3',
        Textures: [],
        Motions: {
          Idle: [{ File: 'wave.motion3.json' }],
          'bandB/anon/jump': [{ File: 'wave.motion3.json' }],
        },
      },
    }));
    const read = await new Live2DPerformanceSourceReader(nodeFiles, f.resolve).read(f.sourceModel);
    const find = (key: string) => read.entries.find(item => item.identity.key === key)!;
    await f.service.savePackage({
      id: 'mixed',
      name: '混合角色包',
      roles: [{ name: 'Hero' }, { name: 'anon' }, { name: 'bandB/anon' }],
      entries: [
        { id: 'hero-idle', kind: 'motion', sourceKey: 'Idle', owner: 'Hero', description: 'Hero idle', source: { kind: 'model', model: f.sourceModel, resourceId: modelPerformanceSourceId(find('Idle')) } },
        { id: 'flat-anon-idle', kind: 'motion', sourceKey: 'Idle', owner: 'anon', description: 'Anon flat idle', source: { kind: 'model', model: f.sourceModel, resourceId: modelPerformanceSourceId(find('Idle')) } },
        { id: 'other-band-anon', kind: 'motion', sourceKey: 'bandB/anon/jump', owner: 'bandB/anon', description: 'Other band jump', source: { kind: 'model', model: f.sourceModel, resourceId: modelPerformanceSourceId(find('bandB/anon/jump')) } },
      ],
    });

    // Villain has bare native 'Idle' and no matching package owner -> must NOT lose native 'Idle'.
    await fs.writeFile(path.join(f.projectA, 'villain.model3.json'), JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'v.moc3', Textures: [], Motions: { Idle: [{ File: 'wave.motion3.json' }] } },
    }));
    // Anon is bound to hierarchical 'mygo/anon' and declares an uncovered 'mygo/anon/native_idle'.
    await fs.writeFile(path.join(f.projectA, 'anon.model3.json'), JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'a.moc3', Textures: [], Motions: { 'mygo/anon/native_idle': [{ File: 'wave.motion3.json' }] } },
    }));
    await f.service.bindModelOwner('anon.model3.json', 'mygo/anon');

    const doc: CurrentSceneDocument = {
      schemaVersion: 5,
      sceneId: 'ai-edge',
      meta: {
        title: 'AI Edge',
        characters: [
          { id: 'villain', name: 'Villain', model: 'villain.model3.json' },
          { id: 'anon', name: 'Anon', model: 'anon.model3.json' },
        ],
      },
      statements: [
        { id: 'act-villain', type: 'characterPerformance', time: 0, params: { target: 'villain', motion: '' } },
        { id: 'act-anon', type: 'characterPerformance', time: 1, params: { target: 'anon', motion: '' } },
      ],
    };
    const catalog = new Live2DPerformanceCatalog(nodeFiles, f.resolve, undefined, f.service);
    const port = createModelCapabilityPort(catalog);

    const villainCaps = await port.queryAt({ document: doc, locator: { kind: 'statement', statementId: 'act-villain' } });
    expect(villainCaps.motions).toContainEqual(expect.objectContaining({ key: 'Idle', source: 'native' }));

    const anonCaps = await port.queryAt({ document: doc, locator: { kind: 'statement', statementId: 'act-anon' } });
    // Flat role 'anon' matches hierarchical modelOwner 'mygo/anon'; 'bandB/anon' is isolated;
    // uncovered native 'mygo/anon/native_idle' keeps its canonical prefix instead of stripping to 'native_idle'.
    expect(anonCaps.motions.map(item => item.key)).toEqual(['mixed@anon:Idle', 'mygo/anon/native_idle']);
    expect(anonCaps.motions[0]).toMatchObject({ source: 'package', owner: 'anon', description: 'Anon flat idle' });
    expect(anonCaps.motions[1]).toMatchObject({ key: 'mygo/anon/native_idle', source: 'native' });
  });
});
