import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as PIXI from 'pixi.js';
import { resolveCubismWebCorePath } from './helpers/live2dRuntimeFixture';
import { createCubismPixiModel, installCubismPixiModelRuntime } from '../engine/CubismPixiModel';
import { CubismPixiLive2DAdapter } from '../engine/Live2DRuntimeAdapter';
import type { CharacterEntry } from '../engine/Live2DConfig';
import Live2DManager from '../engine/Live2DManager';
import { CharacterSynchronizer } from '../engine/coordinators/CharacterSynchronizer';
import { ProxyRegistry } from '../engine/coordinators/ProxyRegistry';
import { SnapshotStore } from '../engine/SnapshotStore';
import { loadCubism3Motion } from '../engine/live2d/cubism3MotionSampler';
import { live2DStageState } from './helpers/live2DStageState';

const corePath = resolveCubismWebCorePath();
const entry = process.env.AEON_CUBISM_TEST_MODEL;
const models: any[] = [];
let engine: any;
function buffer(file: string): ArrayBuffer {
  return new Uint8Array(fs.readFileSync(file)).buffer;
}
async function createModel(eyeBlinkParameters?: string[], motionKey?: string) {
  const root = path.dirname(entry!);
  const json = JSON.parse(fs.readFileSync(entry!, 'utf8'));
  // Local catalogs can contain thousands of unrelated or malformed resources.
  // Load only the real motion under test; generic runtime cases use probes.
  json.FileReferences.Motions = motionKey
    ? { [motionKey]: json.FileReferences.Motions[motionKey] }
    : {};
  json.FileReferences.Expressions = [];
  json.url = 'file://' + entry;
  if (eyeBlinkParameters) {
    json.Groups = (json.Groups ?? []).filter((group: any) => group.Name !== 'EyeBlink');
    json.Groups.push({ Target: 'Parameter', Name: 'EyeBlink', Ids: eyeBlinkParameters });
  }
  // Model sounds are owned by the app, independently of resource motions.
  for (const defs of Object.values(json.FileReferences.Motions ?? {}) as any[]) {
    for (const definition of defs) delete definition.Sound;
  }
  const runtime = engine.Live2DFactory.runtimes[0];
  const core = runtime.createCoreModel(buffer(path.join(root, json.FileReferences.Moc)));
  const settings = runtime.createModelSettings(json);
  const internal = runtime.createInternalModel(core, settings, { motionPreload: engine.MotionPreloadStrategy.NONE, eyeBlink: false });
  const manager = internal.motionManager;
  for (const [group, definitions] of Object.entries(settings.motions) as [string, any[]][]) {
    manager.motionGroups[group] = definitions.map((definition) => manager.createMotion(buffer(path.join(root, definition.File)), group, definition));
  }
  const em = manager.expressionManager;
  if (em) em.expressions = em.definitions.map((definition: any) => em.createExpression(buffer(path.join(root, definition.File)), definition));
  const model = new engine.Live2DModel({ autoUpdate: false, autoFocus: false });
  model.internalModel = internal;
  internal.physics = json.FileReferences.Physics ? runtime.createPhysics(core, buffer(path.join(root, json.FileReferences.Physics))) : undefined;
  installCubismPixiModelRuntime(model);
  addProbeExpression(model, 'F01');
  models.push(model);
  return model;
}

function addProbeExpression(model: any, name = 'probe') {
  const manager = model.internalModel.motionManager.expressionManager;
  const definition = { Name: name, File: `${name}.exp3.json` };
  const data = new TextEncoder().encode(JSON.stringify({
    FadeInTime: 1, FadeOutTime: 1,
    Parameters: [{ Id: 'ParamAngleX', Value: 20, Blend: 'Overwrite' }],
  })).buffer;
  manager.definitions.push(definition);
  manager.expressions.push(manager.createExpression(data, definition));
}

function addProbeMotion(model: any, group = 'probe') {
  const manager = model.internalModel.motionManager;
  const definition = { File: `${group}.motion3.json` };
  manager.definitions[group] = [definition];
  const data = new TextEncoder().encode(JSON.stringify({
    Version: 3,
    Meta: { Duration: 10, Fps: 30, Loop: false, CurveCount: 1, TotalSegmentCount: 1, TotalPointCount: 2, UserDataCount: 0, TotalUserDataSize: 0 },
    Curves: [{ Target: 'Parameter', Id: 'ParamAngleY', Segments: [0, 0, 0, 10, 10] }],
  })).buffer;
  manager.motionGroups[group] = [manager.createMotion(data, group, definition)];
}

describe.skipIf(!corePath || !entry || !fs.existsSync(entry))('real Cubism Core and modern engine', () => {
  beforeAll(async () => {
    const g = globalThis as any;
    vi.stubGlobal('window', g);
    vi.stubGlobal('self', g);
    vi.stubGlobal('WebGLBuffer', class {});
    if (!g.document) vi.stubGlobal('document', { createElement: () => ({ getContext: () => null, style: {} }) });
    vm.runInThisContext(fs.readFileSync(corePath!, 'utf8'), { filename: 'live2dcubismcore.min.js' });
    engine = await import('untitled-pixi-live2d-engine/cubism');
    await engine.cubismReady();
  });
  afterAll(() => { models.forEach((model) => model.destroy()); vi.unstubAllGlobals(); });
  it.each(['absent', 'actual', 'filename', 'stale-absolute'] as const)('resolves bundle resources against the loaded entry with %s JSON url', async (urlKind) => {
    const modelUrl = 'file://' + entry;
    const json = JSON.parse(fs.readFileSync(entry!, 'utf8'));
    if (urlKind === 'absent') delete json.url;
    else if (urlKind === 'actual') json.url = modelUrl;
    else if (urlKind === 'filename') json.url = path.basename(entry!);
    else json.url = 'file:///old-export/model.model3.json';
    const stop = new Error('stop before GPU resource loading');
    const resolved: string[] = [];
    const inspectSettings = (context: { settings: { resolveURL(file: string): string } }) => {
      for (const file of [json.FileReferences.Moc, ...json.FileReferences.Textures]) {
        resolved.push(context.settings.resolveURL(file));
      }
      throw stop;
    };
    const middlewares: unknown[] = engine.Live2DFactory.live2DModelMiddlewares;
    const index = middlewares.indexOf(engine.Live2DFactory.jsonToSettings) + 1;
    const load = vi.spyOn(engine.Live2DLoader, 'load').mockResolvedValue(json);
    middlewares.splice(index, 0, inspectSettings);
    try {
      await expect(createCubismPixiModel(modelUrl, {})).rejects.toBe(stop);
      expect(resolved).toEqual([json.FileReferences.Moc, ...json.FileReferences.Textures]
        .map((file: string) => new URL(file, modelUrl).href));
    } finally {
      middlewares.splice(index, 1);
      load.mockRestore();
    }
  });
  it('plays and samples package motions and lazily registers expressions through the real Core', async () => {
    const model = await createModel();
    model.internalModel.motionManager.expressionManager = undefined;
    const handle = new CubismPixiLive2DAdapter().createModelHandle('package', model, { runtimeFamily: 'cubism3-plus', adapterId: 'untitled-pixi-live2d-engine-cubism', supported: true });
    const motion = JSON.stringify({ Version: 3, Meta: { Duration: 1, Fps: 30, Loop: false, CurveCount: 1, TotalSegmentCount: 1, TotalPointCount: 2, UserDataCount: 0, TotalUserDataSize: 0 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1, 20] }] });
    const expression = JSON.stringify({ Type: 'Live2D Expression', Parameters: [{ Id: 'ParamAngleX', Value: 10, Blend: 'Overwrite' }] });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async uri => new Response(String(uri).endsWith('.motion3.json') ? motion : expression));
    const motionKey = '@performance/motion/package';
    const expressionKey = '@performance/expression/package';
    try {
      expect(await handle.externalPerformances.register({ runtimeKey: motionKey, kind: 'motion', runtimeFamily: 'cubism3-plus', asset: { source: 'wave.motion3.json', runtimeUri: 'https://package/wave.motion3.json' }, metadata: { fadeIn: 0, fadeOut: 0, requiredParameterIds: ['ParamAngleX'], allowPartial: true } })).toMatchObject({ status: 'compatible' });
      expect(await handle.motion.sampleMotion(motionKey, { fps: 30 })).toMatchObject({ status: 'sampled', metadata: { durationSeconds: 1, fadeInSeconds: 0, fadeOutSeconds: 0 }, motion: { tracks: [{ parameterId: 'ParamAngleX' }] } });
      expect(await model.startMotion(motionKey, 0, 3, 0.5, 0)).toBe(true);
      model.update(0);
      expect(handle.parameters.getParameterValues()?.find(parameter => parameter.name === 'ParamAngleX')?.value).toBeCloseTo(10, 1);
      expect(await handle.externalPerformances.register({ runtimeKey: expressionKey, kind: 'expression', runtimeFamily: 'cubism3-plus', asset: { source: 'smile.exp3.json', runtimeUri: 'https://package/smile.exp3.json' } })).toMatchObject({ status: 'compatible' });
      expect(handle.expression.getAvailableExpressions()).toContain(expressionKey);
      expect(model.internalModel.settings.motions[motionKey]).toBeUndefined();
      handle.externalPerformances.unregister(motionKey);
      handle.externalPerformances.unregister(expressionKey);
      expect(handle.motion.getAvailableMotions()).not.toContain(motionKey);
      expect(handle.expression.getAvailableExpressions()).not.toContain(expressionKey);
    } finally { fetch.mockRestore(); }
  });
  it('plays converted custom motion through timeline seek using real Core geometry', async () => {
    const source: { FileReferences: { Motions: Record<string, { File: string }[]> } } = JSON.parse(fs.readFileSync(entry!, 'utf8'));
    const motionKey = process.env.AEON_CUBISM_TEST_MOTION ?? Object.keys(source.FileReferences.Motions)[0];
    expect(motionKey).toBeTruthy();
    const model = await createModel(undefined, motionKey);
    const runtime = { runtimeFamily: 'cubism3-plus', adapterId: 'untitled-pixi-live2d-engine-cubism', supported: true } as const;
    const handle = new CubismPixiLive2DAdapter().createModelHandle('converted', model, runtime);
    const idleSnapshot = handle.snapshot.captureSnapshot()!;
    const positions = model.internalModel.coreModel.getModel().drawables.vertexPositions as readonly Float32Array[];
    const before = positions.map(vertices => vertices.slice());
    const { motion } = await loadCubism3Motion({ kind: 'cubism3-plus', settings: model.internalModel.settings },
      motionKey, async file => buffer(file.startsWith('file:') ? fileURLToPath(file) : path.resolve(path.dirname(entry!), file)));
    const character: CharacterEntry = {
      id: 'converted', model, modelPath: entry!, modelUrl: entry!, runtime,
      adapterId: runtime.adapterId, runtimeHandle: handle, config: {}, injectedParams: {},
      lipSyncParameterIds: new Set(), baseHeight: 100, motionEpoch: 0, idleSnapshot,
    };
    const manager = new Live2DManager();
    live2DStageState(manager).characters.set(character.id, character);
    try {
      manager.setAutoUpdate(false);
      const sync = new CharacterSynchronizer(manager);
      const snapshots = new SnapshotStore();
      snapshots.insert(0, new Map([[character.id, idleSnapshot]]));
      const proxies = new ProxyRegistry();
      const desiredChars = new Map([[character.id, {
        id: character.id, model: entry!, config: {}, motion: { output: motion, time: 0 },
      }]]);
      const scrub = async (time: number) => {
        manager.purgeAllCharacterRuntimeState();
        await sync.syncTo({
          time, desiredChars, transformationProxies: proxies, snapshotStore: snapshots,
          shouldCancel: () => false, skipHardReset: true, isScrubbing: true,
        });
      };
      const target = Math.max(motion.durationSeconds / 2, motion.fadeInSeconds,
        ...motion.tracks.map(track => track.fadeInSeconds ?? 0));
      await scrub(target);
      expect(character.customMotion?.motion.derivedFrom.key).toBe(motionKey);
      const snapshot = handle.snapshot.captureSnapshot()!;
      expect(snapshot.params.some((value, index) => Math.abs(value - idleSnapshot.params[index]) > 1e-4)).toBe(true);
      expect(positions.some((vertices, index) => vertices.some((value, vertex) => Math.abs(value - before[index][vertex]) > 1e-4))).toBe(true);
      const updates = vi.spyOn(model.internalModel.coreModel, 'update');
      const samples: number[] = [];
      for (let index = 0; index < 120; index++) {
        const start = performance.now();
        await scrub(target * ((index * 71) % 120 + 1) / 120);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      const commits = updates.mock.calls.length;
      expect(commits).toBeGreaterThan(0);
      expect(commits).toBeLessThanOrEqual(samples.length);
      const paused = performance.now();
      for (let index = 0; index < 120; index++) await manager.updateAll(16, false);
      expect(updates.mock.calls.length).toBe(commits);
      process.stdout.write(JSON.stringify({
        scrubs: samples.length, coreUpdates: commits, p50: samples[59], p95: samples[113],
        total: samples.reduce((a, b) => a + b, 0), paused: performance.now() - paused,
        pausedUpdates: updates.mock.calls.length - commits,
      }) + '\n');
      updates.mockRestore();
      snapshots.clear();
      await scrub(target);
      expect(handle.snapshot.captureSnapshot()!.params).toEqual(snapshot.params);
    } finally {
      manager.releaseCustomMotion(character);
      live2DStageState(manager).characters.clear();
      handle.dispose({ mode: 'destroy' });
    }
  });
  it('loads a moc3 model with only the modern Core and exposes real parameter names and a probe expression', async () => {
    const model = await createModel();
    model.update(16);
    expect(model.internalModel.coreModel.getParameterIds()).toContain('ParamAngleX');
    expect(model.internalModel.motionManager.expressionManager.definitions.length).toBeGreaterThan(0);
    expect(Array.from(model.internalModel.parameterValues).every(Number.isFinite)).toBe(true);
    expect(model.deltaTime).toBe(0);
  });
  it('reuses prepared drawable bounds until the next visible pose', async () => {
    const model = await createModel();
    const bounds = vi.spyOn(model, 'updateDrawableBounds');
    model.update(16);
    model.prepareForRender();
    model.prepareForRender();
    expect(bounds).toHaveBeenCalledOnce();
    model.update(16);
    model.prepareForRender();
    expect(bounds).toHaveBeenCalledTimes(2);
    bounds.mockRestore();
  });
  it('evaluates the same SDK channels on a snapshot-only model without updating its mesh', async () => {
    const live = await createModel();
    const bake = await createModel();
    const deform = vi.spyOn(bake.internalModel.coreModel, 'update');
    for (const model of [live, bake]) model.setBlink(true, 1000, 0, 0);
    for (const time of [0.1, 0.5, 0.75, 1, 1.25]) {
      live.setSceneTime(time);
      bake.setSceneTime(time);
      live.update(16);
      bake.updateForSnapshot(16);
      const expected = live.captureRuntimeSnapshot('live');
      const actual = bake.captureRuntimeSnapshot('bake');
      expect(actual.params).toEqual(expected.params);
      expect(actual.opacities).toEqual(expected.opacities);
    }
    expect(deform).not.toHaveBeenCalled();
    deform.mockRestore();
  });
  it('returns posed local anchors after a real Core update without rendering', async () => {
    const model = await createModel();
    model.update(0);
    const runtime = { runtimeFamily: 'cubism3-plus', adapterId: 'untitled-pixi-live2d-engine-cubism', supported: true } as const;
    const handle = new CubismPixiLive2DAdapter().createModelHandle('anchor-probe', model, runtime);
    const character: CharacterEntry = {
      id: 'anchor-probe', model, modelPath: entry!, modelUrl: entry!, runtime,
      adapterId: runtime.adapterId, runtimeHandle: handle, config: {}, injectedParams: {},
      baseHeight: model.height, lipSyncParameterIds: new Set(), motionEpoch: 0,
    };
    const manager = new Live2DManager();
    live2DStageState(manager).characters.set(character.id, character);
    const proxy = { x: 960, y: 900, scale: 1, rotation: 0, opacity: 1, z: 0 };
    const proxies = new ProxyRegistry();
    proxies.set(character.id, proxy);
    manager.setScriptEngine({ transformationProxies: proxies });

    try {
      const before = manager.getPoint(character.id, 'head')!;
      const core = model.internalModel.coreModel;
      const ids = core.getParameterIds();
      for (const [id, value] of Object.entries({ ParamAngleX: 30, ParamAngleY: -20, ParamBodyAngleX: 10, ParamBodyAngleY: 12 })) {
        const index = ids.indexOf(id);
        if (index >= 0) core.setParameterValueByIndex(index, value);
      }
      core.update();
      const after = manager.getPoint(character.id, 'head')!;
      expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeGreaterThan(1e-6);

      manager.currentCamera = { position: [0.7, 0.3], zoom: 2 };
      expect(manager.getPoint(character.id, 'head')).toEqual(after);
    } finally {
      live2DStageState(manager).characters.clear();
      handle.dispose({ mode: 'destroy' });
    }
  });
  it('commits a batch of injected parameters with one Core geometry update', async () => {
    const model = await createModel();
    const runtime = new CubismPixiLive2DAdapter();
    const handle = runtime.createModelHandle('cubism-web', model);
    const core = model.internalModel.coreModel;
    model.update(0);
    const positions = core.getModel().drawables.vertexPositions as readonly Float32Array[];
    const before = positions.map(vertices => vertices.slice());
    const update = vi.spyOn(core, 'update');
    const values = { ParamAngleX: 15, ParamAngleY: 10, ParamMouthOpenY: 0.75 };
    try {
      for (const [id, value] of Object.entries(values)) handle.parameters.setInjectedParameter(id, value);
      expect(update).not.toHaveBeenCalled();
      handle.parameters.syncInputParameters();
      expect(update).toHaveBeenCalledOnce();
      expect(positions.some((vertices, index) => vertices.some((value, vertex) => value !== before[index][vertex]))).toBe(true);
      const ids = core.getParameterIds();
      for (const [id, value] of Object.entries(values)) {
        expect(model.internalModel.parameterValues[ids.indexOf(id)]).toBeCloseTo(value);
      }
    } finally {
      update.mockRestore();
    }
  });
  it('sorts native drawables with the Cubism 5 Core render-order API', async () => {
    const model = await createModel();
    model.update(16);
    const core = model.internalModel.coreModel;
    const nativeRenderer = model.internalModel.renderer;
    // Keep the real SDK sorting and visibility logic; only replace GPU work.
    const clippingManager = nativeRenderer._clippingManager;
    const mesh = vi.spyOn(nativeRenderer, 'drawMeshWebGL').mockImplementation(() => {});
    const preDraw = vi.spyOn(nativeRenderer, 'preDraw').mockImplementation(() => {});
    const saveProfile = vi.spyOn(nativeRenderer, 'saveProfile').mockImplementation(() => {});
    const restoreProfile = vi.spyOn(nativeRenderer, 'restoreProfile').mockImplementation(() => {});
    const renderer: any = Object.create(PIXI.WebGLRenderer.prototype);
    Object.assign(renderer, {
      gl: { getParameter: () => null, cullFace() {} }, view: { resolution: 1 },
      geometry: { resetState() {} }, shader: { resetState() {} }, texture: { resetState() {} }, state: { resetState() {} },
      globalUniforms: { globalUniformData: { projectionMatrix: new PIXI.Matrix(), worldTransformMatrix: new PIXI.Matrix(), worldColor: 0xffffffff } },
      renderTarget: { viewport: { x: 0, y: 0, width: 1920, height: 1080 }, renderTarget: { isRoot: false } },
    });
    nativeRenderer._clippingManager = null;
    nativeRenderer.gl = renderer.gl;
    model.gl = renderer.gl;
    try {
      model.renderLive2D(renderer);
      const raw = core.getModel();
      const orders = raw.drawables.renderOrders ?? raw.getRenderOrders();
      const expected = Array.from({ length: core.getDrawableCount() }, (_, i) => i)
        .sort((a, b) => orders[a] - orders[b])
        .filter((i) => core.getDrawableDynamicFlagIsVisible(i));
      expect(mesh.mock.calls.map((call) => call[1])).toEqual(expected);
      expect(expected.length).toBeGreaterThan(0);
    } finally {
      nativeRenderer.gl = null;
      nativeRenderer._clippingManager = clippingManager;
      mesh.mockRestore();
      preDraw.mockRestore();
      saveProfile.mockRestore();
      restoreProfile.mockRestore();
    }
  });
  it('seeks native motion curves and fade weights to the same pose as sequential playback', async () => {
    const model = await createModel();
    addProbeMotion(model);
    const snapshot = model.captureRuntimeSnapshot('haru');
    await model.startMotion('probe', 0, 3, 0, 0.5);
    for (let i = 0; i < 30; i++) model.update(1000 / 60);
    const playback = new Float32Array(model.internalModel.parameterValues);
    await model.restoreAtSceneTime({ id: 'haru', targetSceneTime: 0.5, idleSnapshot: snapshot, motion: { key: 'probe', offset: 0.5, sceneTime: 0.5, fadeInSeconds: 0.5 } });
    // Physics needs frame replay; authored motion parameters must match.
    const ids = model.internalModel.coreModel.getParameterIds();
    expect(playback[ids.indexOf('ParamAngleY')]).toBeGreaterThan(0);
    for (const id of ['ParamAngleX', 'ParamAngleY', 'ParamMouthOpenY']) {
      const index = ids.indexOf(id);
      expect(model.internalModel.parameterValues[index]).toBeCloseTo(playback[index], 3);
    }
  });
  it('starts a native playback fade at the preceding pose and advances from there', async () => {
    const model = await createModel();
    addProbeMotion(model, 'previous');
    addProbeMotion(model);
    const runtime = { runtimeFamily: 'cubism3-plus', adapterId: 'untitled-pixi-live2d-engine-cubism', supported: true } as const;
    const handle = new CubismPixiLive2DAdapter().createModelHandle('actor', model, runtime);
    const manager = new Live2DManager();
    const idleSnapshot = handle.snapshot.captureSnapshot()!;
    live2DStageState(manager).characters.set('actor', {
      id: 'actor', model, modelPath: entry!, modelUrl: entry!, runtime,
      adapterId: runtime.adapterId, runtimeHandle: handle, config: {}, injectedParams: {},
      lipSyncParameterIds: new Set(), baseHeight: 100, motionEpoch: 0, idleSnapshot,
    });
    try {
      const ids = model.internalModel.coreModel.getParameterIds();
      const angle = () => model.internalModel.parameterValues[ids.indexOf('ParamAngleY')];
      const focusAngle = () => model.internalModel.parameterValues[ids.indexOf('ParamAngleX')];
      model.internalModel.focusController.focus(0.25, 0, true);
      await model.startMotion('previous', 0, 3, 5, 0);
      model.update(0);
      expect(angle()).toBeCloseTo(5);
      expect(focusAngle()).toBeCloseTo(7.5);

      manager.playMotion('actor', 'probe', 3, 0, 5);
      await manager.updateAll(0, true, 5000);
      expect(angle()).toBeCloseTo(5);
      expect(focusAngle()).toBeCloseTo(7.5);
      await manager.updateAll(100, false, 5100);
      expect(angle()).toBeGreaterThan(0.1);
      expect(angle()).toBeLessThan(5);
    } finally {
      live2DStageState(manager).characters.clear();
      handle.dispose({ mode: 'destroy' });
    }
  });
  it('holds the motion end pose and restores the file fade after a scene override', async () => {
    const model = await createModel();
    const manager = model.internalModel.motionManager;
    const definition = { File: 'probe.motion3.json' };
    manager.definitions.probe = [definition];
    const motionJson = { Version: 3, Meta: { Duration: 1, Fps: 30, Loop: false, CurveCount: 1, TotalSegmentCount: 1, TotalPointCount: 2, UserDataCount: 0, TotalUserDataSize: 0 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1, 25] }] };
    const motion = manager.createMotion(new TextEncoder().encode(JSON.stringify(motionJson)).buffer, 'probe', definition);
    manager.motionGroups.probe = [motion];
    const fileFade = motion.getFadeInTime();
    await model.startMotion('probe', 0, 3, 0, 0.15);
    expect(motion.getFadeInTime()).toBe(0.15);
    await model.startMotion('probe', 0, 3, 2);
    expect(motion.getFadeInTime()).toBe(fileFade);
    model.update(0);
    const index = model.internalModel.coreModel.getParameterIds().indexOf('ParamAngleX');
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(25);
    model.update(16);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(25);
  });
  it.each([2, 120])('restores a native motion at %ss with one update and retains its pose while paused', async (offset) => {
    const model = await createModel();
    addProbeMotion(model);
    model.internalModel.physics = undefined;
    const baseline = model.captureRuntimeSnapshot('haru');
    const update = vi.spyOn(model.internalModel, 'update');
    const result = await model.restoreAtSceneTime({
      id: 'haru', targetSceneTime: offset, idleSnapshot: baseline,
      motion: { key: 'probe', offset, sceneTime: offset, fadeInSeconds: 0 },
    });
    expect(result).toEqual({ status: 'restored', tierUsed: 'native', diagnostics: [] });
    expect(update).toHaveBeenCalledTimes(1);
    const index = model.internalModel.coreModel.getParameterIds().indexOf('ParamAngleY');
    const expected = Math.min(offset, 10);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(expected, 5);
    for (let i = 0; i < 120; i++) model.update(0);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(expected, 5);
    update.mockRestore();
  });
  it.each([0, 0.25, 0.75])('holds a seeked motion fade pose at %ss while paused and continues on playback', async (offset) => {
    const model = await createModel();
    addProbeMotion(model);
    model.internalModel.physics = undefined;
    const baseline = model.captureRuntimeSnapshot('haru');
    const index = model.internalModel.coreModel.getParameterIds().indexOf('ParamAngleY');
    await model.restoreAtSceneTime({
      id: 'haru', targetSceneTime: offset, idleSnapshot: baseline,
      motion: { key: 'probe', offset, sceneTime: offset, fadeInSeconds: 1 },
    });
    const pausedPose = model.internalModel.parameterValues[index];
    expect(pausedPose).toBeCloseTo(offset * (0.5 - 0.5 * Math.cos(Math.PI * offset)), 5);
    for (let i = 0; i < 120; i++) model.update(0);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(pausedPose, 5);
    model.update(100);
    const resumedTime = offset + 0.1;
    const resumedWeight = 0.5 - 0.5 * Math.cos(Math.PI * resumedTime);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(pausedPose + (resumedTime - pausedPose) * resumedWeight, 5);
  });
  it('reapplies an expression after reset and survives a second loaded model', async () => {
    const model = await createModel();
    await model.setExpressionForSeek('F01', 1);
    model.update(16);
    await model.setExpressionForSeek(null);
    await model.setExpressionForSeek('F01', 1);
    model.update(16);
    expect(model.captureRuntimeSnapshot('haru').expression.key).toBe('F01');
    await createModel();
    model._characterEntry = { injectedParams: { ParamMouthOpenY: 0.85 } };
    model.update(16);
    const index = model.internalModel.coreModel.getParameterIds().indexOf('ParamMouthOpenY');
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(0.85);
  });
  it.each([false, true])('restores expression fade independently of resource motion (motion=%s)', async (withMotion) => {
    const model = await createModel();
    addProbeExpression(model);
    if (withMotion) addProbeMotion(model);
    const baseline = model.captureRuntimeSnapshot('haru');
    const index = model.internalModel.coreModel.getParameterIds().indexOf('ParamAngleX');
    for (const elapsedSeconds of [0, 0.25, 1]) {
      await model.restoreAtSceneTime({
        id: 'haru', targetSceneTime: 5, idleSnapshot: baseline,
        motion: withMotion ? { key: 'probe', offset: 5, sceneTime: 5 } : null,
        expression: { key: 'probe', elapsedSeconds },
      });
      const weight = 0.5 - 0.5 * Math.cos(elapsedSeconds * Math.PI);
      expect(model.internalModel.parameterValues[index]).toBeCloseTo(20 * weight, 4);
      model.update(100);
      const continuedWeight = 0.5 - 0.5 * Math.cos(Math.min(1, elapsedSeconds + 0.1) * Math.PI);
      expect(model.internalModel.parameterValues[index]).toBeCloseTo(20 * continuedWeight, 4);
    }
    model.update(250);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(20, 4);
  });
  it('fully latches an expression without timing metadata and releases it on an explicit reset', async () => {
    const model = await createModel();
    addProbeExpression(model);
    const baseline = model.captureRuntimeSnapshot('haru');
    const index = model.internalModel.coreModel.getParameterIds().indexOf('ParamAngleX');
    await model.restoreAtSceneTime({ id: 'haru', targetSceneTime: 5, idleSnapshot: baseline, expression: { key: 'probe' } });
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(20);
    const snapshot = model.captureRuntimeSnapshot('haru');
    await model.restoreAtSceneTime({ id: 'haru', targetSceneTime: 0, idleSnapshot: baseline, snapshot, expression: { key: null } });
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(baseline.params[index]);
    expect(model.captureRuntimeSnapshot('haru').expression.key).toBeNull();
  });
  it('applies a configured EyeBlink group before native geometry evaluation', async () => {
    const model = await createModel(['ParamEyeLSmile', 'ParamEyeLSmile']);
    const core = model.internalModel.coreModel;
    const index = core.getParameterIds().indexOf('ParamEyeLSmile');
    core.setParameterValueByIndex(index, 1);
    core.saveParameters();
    model.setBlink(true, 1000, 0.75, 0);
    model.update(0);
    expect(model.internalModel.parameterValues[index]).toBeCloseTo(0.5);
    model.setBlink(false, 1000, 0.75, 0);
    model.update(0);
    expect(model.internalModel.parameterValues[index]).toBe(1);
  });
  it('composes Pixi model, parent and render-group opacity at the native draw boundary', async () => {
    const model = await createModel();
    model.update(16);
    const stage = new PIXI.Container({ isRenderGroup: true });
    const parent = new PIXI.Container();
    stage.addChild(parent);
    parent.addChild(model);
    const nativeRenderer = model.internalModel.renderer;
    let drawnAlpha = -1;
    model.internalModel.draw = () => { drawnAlpha = nativeRenderer.getModelColor().a; };
    const renderer: any = Object.create(PIXI.WebGLRenderer.prototype);
    Object.assign(renderer, {
      gl: {}, view: { resolution: 1 },
      geometry: { resetState() {} }, shader: { resetState() {} }, texture: { resetState() {} }, state: { resetState() {} },
      globalUniforms: { globalUniformData: { projectionMatrix: new PIXI.Matrix(), worldTransformMatrix: new PIXI.Matrix(), worldColor: 0xffffffff } },
      renderTarget: { viewport: { x: 0, y: 0, width: 1920, height: 1080 }, renderTarget: { isRoot: false } },
    });
    model.gl = renderer.gl;
    try {
      stage.alpha = 0.5;
      parent.alpha = 0.5;
      model.alpha = 0.25;
      PIXI.updateRenderGroupTransforms(stage.renderGroup!, true);
      renderer.globalUniforms.globalUniformData.worldColor = stage.renderGroup!.worldColorAlpha;
      model.renderLive2D(renderer);
      expect(drawnAlpha).toBeCloseTo(0.25 * 0.5 * (127 / 255), 5);
      expect(nativeRenderer.getModelColor().a).toBe(1);
      stage.alpha = parent.alpha = model.alpha = 1;
      parent.filters = [new PIXI.AlphaFilter({ alpha: 0.25 })];
      PIXI.updateRenderGroupTransforms(stage.renderGroup!, true);
      renderer.globalUniforms.globalUniformData.worldColor = stage.renderGroup!.worldColorAlpha;
      model.renderLive2D(renderer);
      // Timeline fades already use AlphaFilter; native drawing must stay opaque here.
      expect(drawnAlpha).toBe(1);

      model.alpha = 0.25;
      PIXI.updateRenderGroupTransforms(stage.renderGroup!, true);
      parent.removeChild(model);
      model.enableRenderGroup();
      PIXI.updateRenderGroupTransforms(model.renderGroup, true);
      renderer.globalUniforms.globalUniformData.worldColor = model.renderGroup.worldColorAlpha;
      model.renderLive2D(renderer);
      // Rendering the model itself to a bake target puts its alpha in the root uniform.
      expect(drawnAlpha).toBeCloseTo(63 / 255, 5);
    } finally {
      parent.filters?.forEach((filter) => filter.destroy());
      model.parent?.removeChild(model);
      stage.destroy({ children: true });
    }
  });
});
