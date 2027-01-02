import { describe, expect, it, vi } from 'vitest';
import { createCubismModelFixture } from './helpers/cubismModelFixture';
import { settingsManager } from '../ui/SettingsStore';
import { CubismPixiLive2DAdapter } from '../engine/Live2DRuntimeAdapter';
import { refreshCubismCoreViews } from '../engine/CubismPixiModel';
import { submitLive2DBakeFrameBatch } from '../engine/live2d/runtime/Live2DRuntimeControlModule';

describe('Cubism Pixi runtime controls', () => {
  it('matches the authored blink pose in a bake frame and a direct seek at the same scene time', async () => {
    const stage = new CubismPixiLive2DAdapter().createModelHandle('stage', createCubismModelFixture().model);
    const fixture = createCubismModelFixture();
    const bake = new CubismPixiLive2DAdapter().createModelHandle('bake', fixture.model);
    const renderer = { render: vi.fn() };
    try {
      stage.blink.set(true, 1000, 0.75, 0);
      await stage.performance.restoreSeekState({ id: 'stage', targetSceneTime: 0.75 });
      bake.blink.set(true, 1000, 0.75, 0);
      await submitLive2DBakeFrameBatch({
        operations: [{ handle: bake, isCurrent: () => true, sceneTimeSeconds: 0.75, renderer: renderer as any }],
        deltaMs: 1000 / 30, isCurrent: () => true,
      });
      const values = (handle: typeof stage) => handle.parameters.getParameterValues()?.filter((parameter) => parameter.name.includes('Eye'));
      expect(values(bake)?.map((parameter) => parameter.value)).toEqual(values(stage)?.map((parameter) => parameter.value));
      expect(values(bake)?.[0].value).toBeCloseTo(0.5);
      expect(fixture.core.update).not.toHaveBeenCalled();
      expect(renderer.render).not.toHaveBeenCalled();
    } finally {
      stage.dispose({ mode: 'destroy' });
      bake.dispose({ mode: 'destroy' });
    }
  });

  it('applies look-at and resumes an authored transition from its seek position', () => {
    const { model } = createCubismModelFixture(['ParamAngleX', 'ParamAngleY', 'ParamEyeBallX', 'ParamEyeBallY']);
    const handle = new CubismPixiLive2DAdapter().createModelHandle('haru', model);
    const values = () => new Map(handle.parameters.getParameterValues()?.map((parameter) => [parameter.name, parameter.value]));
    handle.focus.apply({ focusX: 0.8, focusY: -0.4, duration: 0 });
    handle.frame.submit({ deltaMs: 0, shouldAdvance: true });
    expect(values().get('ParamAngleX')).toBeCloseTo(24);
    expect(values().get('ParamEyeBallY')).toBeCloseTo(-0.4);
    handle.focus.apply({ focusX: 0, focusY: 0, duration: 1, options: { fromX: 0.8, fromY: -0.4, elapsed: 0.5, ease: 'none' } });
    handle.focus.manageAnimations('pause');
    handle.frame.submit({ deltaMs: 0, shouldAdvance: true });
    expect(values().get('ParamAngleX')).toBeCloseTo(12);
    expect(values().get('ParamEyeBallY')).toBeCloseTo(-0.2);
    handle.focus.manageAnimations('resume');
    handle.focus.manageAnimations('stop');
    handle.frame.submit({ deltaMs: 0, shouldAdvance: true });
    expect(values().get('ParamAngleX')).toBeCloseTo(0);
    handle.dispose({ mode: 'destroy' });
  });

  it('keeps a custom eye curve while the other eye blinks and restores blink on release', () => {
    const { model } = createCubismModelFixture();
    const handle = new CubismPixiLive2DAdapter().createModelHandle('haru', model);
    const stage = handle.customMotion.installStage({
      getState: () => ({
        motion: {
          kind: 'custom', durationSeconds: 1, fadeInSeconds: 0,
          derivedFrom: { key: 'wink' },
          tracks: [{ parameterId: 'ParamEyeLOpen', keyframes: [{ time: 0, value: 0.4 }, { time: 1, value: 0.4 }] }],
        },
        startSceneTime: 0, handoff: { values: {} }, controlledParameterIds: ['ParamEyeLOpen'],
      }),
    });
    expect(stage).not.toBeNull();
    stage!.setSceneTime(0.75);
    handle.blink.set(true, 1000, 0.75, 0);
    handle.frame.submit({ deltaMs: 0, shouldAdvance: true });
    const values = () => new Map(handle.parameters.getParameterValues()?.map((parameter) => [parameter.name, parameter.value]));
    expect(values().get('ParamEyeLOpen')).toBeCloseTo(0.4);
    expect(values().get('ParamEyeROpen')).toBeCloseTo(0.5);
    stage!.dispose();
    handle.frame.submit({ deltaMs: 0, shouldAdvance: true });
    expect(values().get('ParamEyeLOpen')).toBeCloseTo(0.2);
    handle.dispose({ mode: 'destroy' });
  });

  it('registers an external motion from its runtime URI without changing model settings', async () => {
    const { model, motionManager } = createCubismModelFixture();
    const originalMotions = model.internalModel.settings.motions;
    const motion = {
      _motionData: { duration: 2.5, curves: [] },
      getFadeInTime: () => 0,
      setFadeInTime: vi.fn(), setFadeOutTime: vi.fn(), setOffsetTime: vi.fn(),
      setupMotionQueueEntry: vi.fn(),
    };
    const createMotion = vi.fn(() => motion);
    motionManager.createMotion = createMotion;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    })));
    const entries: any[] = [];
    motionManager.queueManager = {
      startMotion: vi.fn(() => { entries.push({ _motion: motion }); return 1; }),
      getCubismMotionQueueEntries: () => entries,
      stopAllMotions: vi.fn(),
    };

    try {
      const result = await model.registerExternalMotion('wave', {
        source: 'wave.motion3.json', runtimeUri: 'asset://wave.motion3.json',
      });
      expect(result.status).toBe('compatible');
      expect(createMotion).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'wave', expect.objectContaining({ File: 'wave.motion3.json' }));
      expect(model.internalModel.settings.motions).toBe(originalMotions);
      await model.preloadMotion('wave');
      expect(model.getMotionDuration('wave')).toBe(2.5);
      expect(await model.startMotion('wave')).toBe(true);
      expect(motionManager.queueManager.startMotion).toHaveBeenCalledWith(motion, false);
      expect(model.getExternalPerformanceKeys('motion')).toEqual(['wave']);
      model.unregisterExternalPerformance('wave');
      expect(model.getExternalPerformanceKeys('motion')).toEqual([]);
      expect(await model.startMotion('wave')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('restores original fade-in time on external motions after a per-play fadeInSeconds override', async () => {
    const { model, motionManager } = createCubismModelFixture();
    let currentFadeIn = 0.6;
    const curve = { fadeInTime: 0.4 };
    const motion = {
      _motionData: { duration: 2, curves: [curve] },
      getFadeInTime: () => currentFadeIn,
      setFadeInTime: vi.fn((value: number) => { currentFadeIn = value; }),
      setFadeOutTime: vi.fn(),
      setOffsetTime: vi.fn(),
      setupMotionQueueEntry: vi.fn(),
    };
    motionManager.createMotion = vi.fn(() => motion);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    })));
    const entries: unknown[] = [];
    motionManager.queueManager = {
      startMotion: vi.fn(() => { entries.push({ _motion: motion }); return 1; }),
      getCubismMotionQueueEntries: () => entries,
      stopAllMotions: vi.fn(),
    };

    try {
      await model.registerExternalMotion('wave', {
        source: 'wave.motion3.json', runtimeUri: 'asset://wave.motion3.json',
      }, { fadeIn: 0.6 });
      expect(await model.startMotion('wave', 0, 3, 0, 0.15)).toBe(true);
      expect(currentFadeIn).toBe(0.15);
      expect(curve.fadeInTime).toBe(-1);

      expect(await model.startMotion('wave', 0, 3, 0, undefined)).toBe(true);
      expect(currentFadeIn).toBe(0.6);
      expect(curve.fadeInTime).toBe(0.4);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('resolves a registered external expression through the normal expression control', async () => {
    const { model, expressionManager } = createCubismModelFixture();
    const expression = { getFadeInTime: () => 0, setupMotionQueueEntry: vi.fn() };
    expressionManager.createExpression = vi.fn(() => expression);
    const startMotion = vi.fn(() => 1);
    expressionManager.queueManager = {
      startMotion,
      getCubismMotionQueueEntries: () => [{ _motion: expression }],
      stopAllMotions: vi.fn(),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) })));

    try {
      const result = await model.registerExternalExpression('happy', {
        source: 'happy.exp3.json', runtimeUri: 'asset://happy.exp3.json',
      });
      expect(result.status).toBe('compatible');
      await model.setExpressionForSeek('happy', 0.4);
      expect(startMotion).toHaveBeenCalledWith(expression, false);
      expect(expressionManager.currentExpression).toBe(expression);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('returns structured diagnostics when an external performance cannot be fetched', async () => {
    const { model } = createCubismModelFixture();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })));
    try {
      const result = await model.registerExternalMotion('missing', {
        source: 'missing.motion3.json', runtimeUri: 'asset://missing.motion3.json',
      });
      expect(result).toEqual(expect.objectContaining({
        status: 'incompatible', missingParameterIds: [], ignoredParameterIds: [],
      }));
      expect(result.diagnostics.join(' ')).toContain('fetch');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves the legacy Core drawable render orders', () => {
    const { core } = createCubismModelFixture();
    const orders = new Int32Array([2, 0, 1]);
    vi.spyOn(core, 'getModel').mockReturnValue({ drawables: { count: 3, renderOrders: orders } } as any);
    expect((core as any).getDrawableRenderOrders()).toBe(orders);
  });
  it('reads current model-level render orders after a Core view is replaced', () => {
    const { core } = createCubismModelFixture();
    const raw = {
      drawables: { count: 3 }, renderOrders: new Int32Array([2, 0, 1]),
      getRenderOrders() { return this.renderOrders; },
    };
    vi.spyOn(core, 'getModel').mockReturnValue(raw as any);
    expect((core as any).getDrawableRenderOrders()).toBe(raw.renderOrders);
    raw.renderOrders = new Int32Array([0, 2, 1]);
    expect((core as any).getDrawableRenderOrders()).toBe(raw.renderOrders);
  });
  it('removes offscreen rank gaps while preserving drawable order', () => {
    const { core } = createCubismModelFixture();
    const orders = new Int32Array([4, 0, 2, 1, 3]);
    vi.spyOn(core, 'getModel').mockReturnValue({
      drawables: { count: 3 }, getRenderOrders: () => orders,
    } as any);
    expect(Array.from((core as any).getDrawableRenderOrders())).toEqual([2, 0, 1]);
    expect(Array.from(orders)).toEqual([4, 0, 2, 1, 3]);
  });
  it('releases deferred geometry on cancellation and SDK failure, and commits paused edits once', () => {
    const { model, internal, core, drawn } = createCubismModelFixture();
    const handle = new CubismPixiLive2DAdapter().createModelHandle('hero', model);
    const update = core.update;
    const cancel = handle.frame.deferSeekGeometry!()!;
    model.update(16);
    cancel(false);
    expect(update).not.toHaveBeenCalled();
    internal.update.mockImplementationOnce(() => { throw new Error('bad pose'); });
    expect(() => model.updateForSnapshot(16)).toThrow('bad pose');
    expect(core.update).toBe(update);
    const old = handle.frame.deferSeekGeometry!()!;
    const current = handle.frame.deferSeekGeometry!()!;
    model.update(16);
    old(true);
    expect(update).not.toHaveBeenCalled();
    current(true);
    expect(update).toHaveBeenCalledOnce();
    handle.parameters.setInjectedParameter('ParamAngleX', 23);
    handle.parameters.syncInputParameters();
    handle.parameters.syncInputParameters();
    expect(drawn()[4]).toBe(23);
    expect(update).toHaveBeenCalledTimes(2);
    core._partOpacities[0] = 0.5;
    handle.parameters.syncInputParameters();
    expect(update).toHaveBeenCalledTimes(3);
    handle.dispose({ mode: 'destroy' });
  });

  it('computes geometry before render and applies mouth injection after expressions without saving it', () => {
    const { model, internal, core, drawn, saved } = createCubismModelFixture();
    internal.on('expressionUpdate', () => core.setParameterValueByIndex(3, 0.2));
    model._characterEntry = { injectedParams: { ParamMouthOpenY: 0.85 } };
    model.update(16);
    expect(drawn()[3]).toBeCloseTo(0.85);
    expect(saved()[3]).toBeCloseTo(0);
    expect(core.update).toHaveBeenCalledOnce();
    expect(model.deltaTime).toBe(0);
  });
  it('preserves a restored motion baseline across native loadParameters calls', () => {
    const { model, drawn, saved } = createCubismModelFixture();
    const snapshot = { params: new Float32Array([1, 1, 0, 0, 12]), opacities: new Float32Array([0.6]) };
    model.applyRuntimeSnapshot(snapshot);
    model.update(16);
    expect(drawn()[4]).toBeCloseTo(12);
    expect(saved()[4]).toBeCloseTo(12);
    expect(model.internalModel.partOpacities[0]).toBeCloseTo(0.6);
  });
  it('restores the displayed snapshot but blends the next native frame from the original motion pose', () => {
    const { model, core, motionManager, drawn } = createCubismModelFixture(['ParamAngleX']);
    const handle = new CubismPixiLive2DAdapter().createModelHandle('actor', model);
    try {
      motionManager.update.mockImplementationOnce(() => {
        core.setParameterValueByIndex(0, 4);
        return true;
      });
      handle.focus.apply({ focusX: 0.25, focusY: 0, duration: 0 });
      model.update(16);
      const snapshot = handle.snapshot.captureSnapshot()!;
      expect(snapshot.params[0]).toBeCloseTo(11.5);

      motionManager.update.mockImplementation(() => {
        core.setParameterValueByIndex(0, core.getParameterValueByIndex(0) / 2);
        return true;
      });
      model.update(16);
      handle.snapshot.applySnapshot(snapshot);
      expect(drawn()[0]).toBeCloseTo(11.5);
      expect(handle.parameters.getParameterValues()?.[0].value).toBeCloseTo(11.5);
      handle.focus.apply({ focusX: -0.25, focusY: 0, duration: 0 });
      model.update(16);
      expect(drawn()[0]).toBeCloseTo(2 - 7.5);
    } finally {
      handle.dispose({ mode: 'destroy' });
    }
  });
  it('blends motions once per timestamp while preserving stage hooks and snapshot restores', () => {
    const { model, internal, core, motionManager, drawn } = createCubismModelFixture();
    motionManager.update.mockImplementation(() => {
      const current = core.getParameterValueByIndex(4);
      core.setParameterValueByIndex(4, current + (10 - current) * 0.25);
      return true;
    });
    const stage = vi.fn();
    internal.on('afterMotionUpdate', stage);
    model.update(16);
    expect(drawn()[4]).toBe(2.5);
    for (let i = 0; i < 120; i++) model.update(0);
    expect(drawn()[4]).toBe(2.5);
    expect(motionManager.update).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenCalledTimes(121);

    model.applyRuntimeSnapshot({ params: new Float32Array([1, 1, 0, 0, 6]) });
    model.update(0);
    expect(drawn()[4]).toBe(7);
    model.stopAllMotions();
    model.update(0);
    expect(motionManager.update).toHaveBeenCalledTimes(3);
    model.update(16);
    expect(motionManager.update).toHaveBeenCalledTimes(4);
  });
  it('returns native parameter names, expression names and runtime identity through the existing handle', () => {
    const { model } = createCubismModelFixture();
    const handle = new CubismPixiLive2DAdapter().createModelHandle('haru', model);
    expect(handle.parameters.getParameterValues()?.[0].name).toBe('ParamEyeLOpen');
    expect(handle.expression.getAvailableExpressions()).toEqual(['smile']);
    expect(handle.snapshot.captureSnapshot()?.adapterId).toBe('untitled-pixi-live2d-engine-cubism');
  });
  it('starts with blink disabled and matches blink and breath poses on repeated seeks', async () => {
    const { model, drawn } = createCubismModelFixture();
    model.update(800);
    expect(drawn()[0]).toBe(1);
    model.setBlink(true, 1000, 0.8, 0);
    await model.restoreAtSceneTime({ id: 'haru', targetSceneTime: 0.8 });
    const first = drawn().slice();
    await model.restoreAtSceneTime({ id: 'haru', targetSceneTime: 0.8 });
    expect(drawn()).toEqual(first);
    expect(first[0]).toBeCloseTo(0);
    model.setBlink(false, 1000, 0.8, 0);
    model.update(0);
    expect(drawn()[0]).toBe(1);
  });
  it('restores Cubism 3+ state with an O(1) native queue offset', async () => {
    const { model, internal } = createCubismModelFixture();
    const physics = { initialize: vi.fn() };
    const pose = { reset: vi.fn() };
    const focus = { focus: vi.fn(), vx: 4, vy: -3 };
    internal.physics = physics;
    internal.pose = pose;
    internal.focusController = focus;
    const update = vi.spyOn(internal, 'update');
    const startMotion = vi.spyOn(model, 'startMotion').mockResolvedValue(true);

    const result = await model.restoreAtSceneTime({
      id: 'haru',
      targetSceneTime: 1,
      motion: { key: 'wave', offset: 120, sceneTime: 1 },
    });

    expect(result).toEqual({ status: 'restored', tierUsed: 'native', diagnostics: [] });
    expect(startMotion).toHaveBeenCalledWith('wave', 0, 3, 120, undefined);
    expect(physics.initialize).toHaveBeenCalledOnce();
    expect(pose.reset).toHaveBeenCalledOnce();
    expect(focus.focus).toHaveBeenCalledWith(0, 0, true);
    expect(focus.vx).toBe(0);
    expect(focus.vy).toBe(0);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.any(Number), expect.any(Number));
  });
  it('evaluates breath every frame even when a resource motion writes that parameter', () => {
    const { model, internal, core, drawn } = createCubismModelFixture();
    internal.on('afterMotionUpdate', () => core.setParameterValueByIndex(2, 0));
    model.update(16);
    const first = drawn()[2];
    model.update(100);
    expect(drawn()[2]).not.toBe(first);
    expect(drawn()[2]).toBeGreaterThan(0.5);
  });
  it('blinks only the configured parameters and deduplicates EyeBlink group ids', () => {
    const { model, core, drawn } = createCubismModelFixture(
      ['ParamEyeLOpen', 'CustomEyeOpen'], ['CustomEyeOpen', 'CustomEyeOpen'],
    );
    core.setParameterValueByIndex(1, 1);
    core.saveParameters();
    model.setBlink(true, 1000, 0.75, 0);
    model.update(0);
    expect(drawn()[0]).toBe(1);
    expect(drawn()[1]).toBeCloseTo(0.5);
    model.setBlink(false, 1000, 0.75, 0);
    model.update(0);
    expect(drawn()[1]).toBe(1);
  });
  it('falls back to legacy eye parameter names when no EyeBlink group is configured', () => {
    const { model, core, drawn } = createCubismModelFixture(['PARAM_EYE_L_OPEN', 'PARAM_EYE_R_OPEN']);
    core.setParameterValueByIndex(0, 1);
    core.setParameterValueByIndex(1, 1);
    core.saveParameters();
    model.setBlink(true, 1000, 0.8, 0);
    model.update(0);
    expect(Array.from(drawn())).toEqual([0, 0]);
  });
  it.each([null, ''])('cancels an expression load when a newer reset (%s) takes ownership', async (resetKey) => {
    const { model, expressionManager } = createCubismModelFixture();
    let resolve!: (value: object) => void;
    expressionManager.loadExpression.mockReturnValue(new Promise((done) => { resolve = done; }));
    const pending = model.setExpressionForSeek('smile');
    await model.setExpressionForSeek(resetKey);
    resolve({});
    await pending;
    expect(expressionManager.setExpression).not.toHaveBeenCalled();
    expect(model.captureRuntimeSnapshot('haru').expression.key).toBeNull();
  });
  it('clears an active expression when the UI sends an empty string', async () => {
    const { model, expressionManager } = createCubismModelFixture();
    await model.setExpressionForSeek('smile');
    expressionManager.stopAllExpressions.mockClear();
    model.setExpression('');
    await Promise.resolve();
    expect(expressionManager.stopAllExpressions).toHaveBeenCalledOnce();
    expect(model.captureRuntimeSnapshot('haru').expression.key).toBeNull();
  });
  it('cancels in-flight expression writes when the model is disposed', async () => {
    const { model, expressionManager, internal } = createCubismModelFixture();
    let resolve!: (value: object) => void;
    expressionManager.loadExpression.mockReturnValue(new Promise((done) => { resolve = done; }));
    const pending = model.setExpressionForSeek('smile');
    model.destroy();
    resolve({});
    await pending;
    expect(expressionManager.setExpression).not.toHaveBeenCalled();
    expect(internal.listenerCount('beforeModelUpdate')).toBe(0);
  });
  it('uses the Pixi v8 render target contract for bake and releases its private target on disposal', () => {
    const { model } = createCubismModelFixture();
    const renderer = { render: vi.fn() };
    model.renderForBake(renderer);
    const target = renderer.render.mock.calls[0][0].target;
    expect(renderer.render).toHaveBeenCalledWith({ container: model, target, clear: true });
    model.destroy();
    expect(target.destroyed).toBe(true);
  });
  it('reports a missing motion instead of silently claiming a native seek succeeded', async () => {
    const { model } = createCubismModelFixture();
    const result = await model.restoreAtSceneTime({ id: 'haru', targetSceneTime: 1, motion: { key: 'missing', offset: 1, sceneTime: 1 } });
    expect(result.status).toBe('fallback');
    expect(result.diagnostics).toEqual(['Motion "missing" was not available.']);
  });
  it('refreshes all cached Core views when the heap grows for another model', () => {
    const initial = new ArrayBuffer(256);
    const grown = initial.slice(0);
    const raw = { _ptr: 8, parameters: { values: new Float32Array(initial, 16, 1) }, renderOrders: new Int32Array(initial, 32, 1) };
    const core: any = { getModel: () => raw };
    class Parameters {
      values = new Float32Array(grown, 16, 1);
      minimumValues = new Float32Array(grown, 40, 1);
      maximumValues = new Float32Array(grown, 44, 1);
    }
    class Parts { opacities = new Float32Array(grown, 48, 1); }
    class Drawables { vertexPositions = [new Float32Array(grown, 64, 1)]; }
    vi.stubGlobal('Live2DCubismCore', { Parameters, Parts, Drawables, CanvasInfo: class {} });
    try {
      refreshCubismCoreViews(core);
      core._parameterValues[0] = 1.25;
      expect(new Float32Array(grown, 16, 1)[0]).toBe(1.25);
      expect((raw as any).drawables.vertexPositions[0].buffer).toBe(grown);
      expect(raw.renderOrders.buffer).toBe(grown);
    } finally { vi.unstubAllGlobals(); }
  });

  it('normalizes Unity numeric expression blend enums for both native and external expressions', async () => {
    const nativeCreate = vi.fn((data: ArrayBuffer) => ({
      getFadeInTime: () => 0,
      setupMotionQueueEntry: vi.fn(),
      parsed: JSON.parse(new TextDecoder().decode(new Uint8Array(data))),
    }));
    const { model, expressionManager } = createCubismModelFixture(undefined, [], {
      stopAllExpressions: vi.fn(),
      resetExpression: vi.fn(),
      getExpressionIndex: (key: string) => key === 'smile' ? 0 : -1,
      loadExpression: vi.fn(async () => ({})),
      setExpression: vi.fn(async () => true),
      createExpression: nativeCreate,
      queueManager: { getCubismMotionQueueEntries: () => [] },
    });

    const unityPayload = new TextEncoder().encode(JSON.stringify({
      Type: 'Live2D Expression',
      Parameters: [
        { Id: 'ParamAngleX', Value: 10, Blend: 0 },
        { Id: 'ParamEyeLSmile', Value: 1, Blend: 1 },
        { Id: 'ParamEyeLOpen', Value: 0, Blend: 2 },
      ],
    })).buffer;
    const nativeResult = expressionManager.createExpression(unityPayload, { Name: 'smile', File: 'smile.exp3.json' });
    expect(nativeResult.parsed.Parameters.map((item: { Blend: unknown }) => item.Blend)).toEqual(['Overwrite', 'Add', 'Multiply']);

    const standardPayload = new TextEncoder().encode(JSON.stringify({
      Type: 'Live2D Expression',
      Parameters: [{ Id: 'ParamEyeLOpen', Value: 0, Blend: 'Multiply' }],
    })).buffer;
    expressionManager.createExpression(standardPayload, { Name: 'standard', File: 'standard.exp3.json' });
    expect(nativeCreate.mock.calls[1][0]).toBe(standardPayload);

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => unityPayload })));
    try {
      const externalResult = await model.registerExternalExpression('external-smile', {
        source: 'smile.exp3.json', runtimeUri: 'asset://smile.exp3.json',
      });
      expect(externalResult.status).toBe('compatible');
      const externalPassed = nativeCreate.mock.calls[2][0];
      expect(JSON.parse(new TextDecoder().decode(new Uint8Array(externalPassed))).Parameters.map((item: { Blend: unknown }) => item.Blend))
        .toEqual(['Overwrite', 'Add', 'Multiply']);
    } finally {
      vi.unstubAllGlobals();
    }

    const fallbackCreate = vi.fn((data: ArrayBuffer) => ({
      getFadeInTime: () => 0,
      setupMotionQueueEntry: vi.fn(),
      parsed: JSON.parse(new TextDecoder().decode(new Uint8Array(data))),
    }));
    const fallbackFixture = createCubismModelFixture(undefined, [], {
      stopAllExpressions: vi.fn(),
      resetExpression: vi.fn(),
      getExpressionIndex: () => -1,
      loadExpression: vi.fn(async () => undefined),
      setExpression: vi.fn(async () => false),
      createExpression: () => undefined,
      queueManager: { getCubismMotionQueueEntries: () => [] },
    }, {
      Live2DCubismFramework: { CubismExpressionMotion: { create: fallbackCreate } },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => unityPayload })));
    try {
      const fallbackResult = await fallbackFixture.model.registerExternalExpression('fallback-smile', {
        source: 'smile.exp3.json', runtimeUri: 'asset://smile.exp3.json',
      });
      expect(fallbackResult.status).toBe('compatible');
      expect(fallbackCreate.mock.calls[0][0]).toBeInstanceOf(ArrayBuffer);
      expect(JSON.parse(new TextDecoder().decode(new Uint8Array(fallbackCreate.mock.calls[0][0]))).Parameters.map((item: { Blend: unknown }) => item.Blend))
        .toEqual(['Overwrite', 'Add', 'Multiply']);
    } finally {
      vi.unstubAllGlobals();
    }

    settingsManager.set('autoConvertUnityExpressionBlend', false);
    try {
      const disabledResult = expressionManager.createExpression(unityPayload, { Name: 'smile', File: 'smile.exp3.json' });
      expect(disabledResult.parsed.Parameters.map((item: { Blend: unknown }) => item.Blend)).toEqual([0, 1, 2]);
      expect(nativeCreate.mock.calls.at(-1)?.[0]).toBe(unityPayload);
    } finally {
      settingsManager.set('autoConvertUnityExpressionBlend', true);
    }
  });
});
