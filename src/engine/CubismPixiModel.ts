import * as PIXI from 'pixi.js';
import { loadCubismEngineModule, type Live2DModel } from './Live2DEngineBridge';
import { captureModelSnapshot, type ModelSnapshot } from './Live2DConfig';
import type { Live2DModelCreateOptions, Live2DSeekRestoreInput, Live2DSeekRestoreResult } from './runtime/Live2DRuntimeContracts';
import type { Live2DPerformanceMetadata, PerformanceCompatibility, PreparedAssetRef } from './runtime/Live2DRuntimeContracts';
import { createBlinkControlState, evaluateBlinkMultiplier } from './live2d/blinkController';
import { normalizeCubism3ExpressionBuffer } from './live2d/cubism3ExpressionBlend';
import { manageRuntimeFocusAnimations } from './live2d/runtime/RuntimeFocus';
import { installLive2DRenderPreparation } from './live2d/runtime/Live2DRenderPreparation';
import { loadCubismModelDisplayInfo } from './runtime/CubismModelAnchors';
import { CubismFrameGeometry } from './runtime/CubismFrameGeometry';
import { CubismDrawState } from './runtime/CubismDrawState';
import { cubismParameterTable } from './runtime/modelMetadata';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
function parameterId(id: any): string {
  const value = typeof id === 'string' ? id : id?.getString?.();
  return typeof value === 'string' ? value : value?.s ?? '';
}

/**
 * Clear stateful Cubism 3+ subsystems before restoring from a scene snapshot.
 * Parameters/opacities are restored immediately after this reset, so Pose's
 * authored default selection cannot overwrite the seek handoff pose.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
function resetCubismStateForRestore(internal: any, core: any): void {
  const physics = internal?.physics;
  physics?.initialize?.();
  if (physics && typeof physics === 'object') {
    // CubismPhysics.initialize() resets particle positions but intentionally
    // keeps interpolation history for ordinary runtime use. Seek replay needs
    // a fresh integrator so the result cannot depend on a previous seek.
    if ('_currentRemainTime' in physics) physics._currentRemainTime = 0;
    for (const field of ['_currentRigOutputs', '_previousRigOutputs']) {
      const outputs = physics[field];
      const size = outputs?.getSize?.() ?? 0;
      for (let index = 0; index < size; index++) {
        const values = outputs.at(index)?.outputs;
        const valueSize = values?.getSize?.() ?? 0;
        for (let valueIndex = 0; valueIndex < valueSize; valueIndex++) values.set(valueIndex, 0);
      }
    }
  }
  internal?.pose?.reset?.(core);
  const focus = internal?.focusController;
  focus?.focus?.(0, 0, true);
  if (focus && typeof focus === 'object') {
    if ('vx' in focus) focus.vx = 0;
    if ('vy' in focus) focus.vy = 0;
  }
}

/** The SDK caches native memory views. A second model may grow the shared heap. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
export function refreshCubismCoreViews(coreModel: any): void {
  const raw = coreModel?.getModel?.();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  const core = (globalThis as any).Live2DCubismCore ?? (typeof window !== 'undefined' ? window.Live2DCubismCore : null);
  if (typeof raw?._ptr !== 'number' || !core?.Parameters) return;
  const parameters = new core.Parameters(raw._ptr);
  if (raw.parameters?.values?.buffer === parameters.values.buffer) return;
  raw.parameters = parameters;
  raw.parts = new core.Parts(raw._ptr);
  raw.drawables = new core.Drawables(raw._ptr);
  if (core.Offscreens) raw.offscreens = new core.Offscreens(raw._ptr);
  raw.canvasinfo = new core.CanvasInfo(raw._ptr);
  if (raw.renderOrders) {
    raw.renderOrders = new Int32Array(parameters.values.buffer, raw.renderOrders.byteOffset, raw.renderOrders.length);
  }
  coreModel._parameterValues = parameters.values;
  coreModel._parameterMinimumValues = parameters.minimumValues;
  coreModel._parameterMaximumValues = parameters.maximumValues;
  coreModel._partOpacities = raw.parts.opacities;
  if (raw.offscreens) coreModel._offscreenOpacities = raw.offscreens.opacities;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
function queueEntries(queue: any): any[] {
  const entries = queue?.getCubismMotionQueueEntries?.();
  if (Array.isArray(entries)) return entries;
  return Array.from({ length: entries?.getSize?.() ?? 0 }, (_, index) => entries.at(index));
}

type CubismExternalEngine = {
  Live2DCubismFramework?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
    CubismMotion?: { create: (buffer: ArrayBuffer, size: number) => any };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
    CubismExpressionMotion?: { create: (buffer: ArrayBuffer, size: number) => any };
  };
  [key: string]: unknown;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
function modelParameterIds(core: any): Set<string> {
  const ids = new Set<string>();
  const count = core?.getParameterCount?.() ?? 0;
  for (let index = 0; index < count; index++) ids.add(parameterId(core.getParameterId(index)));
  return ids;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
function externalParameterIds(kind: 'motion' | 'expression', value: any): string[] {
  if (kind === 'motion') {
    const curves = value?._motionData?.curves;
    const list = Array.isArray(curves)
      ? curves
      : Array.from({ length: curves?.getSize?.() ?? 0 }, (_, index) => curves.at(index));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
    return list.map((curve: any) => parameterId(curve?.id)).filter(Boolean);
  }
  const parameters = value?.getExpressionParameters?.();
  const list = Array.isArray(parameters)
    ? parameters
    : Array.from({ length: parameters?.getSize?.() ?? 0 }, (_, index) => parameters.at(index));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  return list.map((entry: any) => parameterId(entry?.parameterId)).filter(Boolean);
}

function compatibilityForExternal(
  kind: 'motion' | 'expression',
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  value: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  core: any,
  metadata?: Live2DPerformanceMetadata,
): PerformanceCompatibility {
  const available = modelParameterIds(core);
  const referenced = [...new Set(externalParameterIds(kind, value))];
  const required = metadata?.requiredParameterIds ?? [];
  const missingParameterIds = required.filter((id) => !available.has(id));
  const ignoredParameterIds = referenced.filter((id) => !available.has(id));
  const diagnostics = ignoredParameterIds.length
    ? [`${kind} references unknown parameter ids: ${ignoredParameterIds.join(', ')}.`]
    : [];
  if (missingParameterIds.length && !metadata?.allowPartial) {
    diagnostics.unshift(`Missing required parameter ids: ${missingParameterIds.join(', ')}.`);
    return { status: 'incompatible', missingParameterIds, ignoredParameterIds, diagnostics };
  }
  return {
    status: missingParameterIds.length || ignoredParameterIds.length ? 'partial' : 'compatible',
    missingParameterIds,
    ignoredParameterIds,
    diagnostics,
  };
}

const wrappedExpressionManagers = new WeakSet<object>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
function installExpressionBlendNormalization(expressionManager: any): void {
  if (!expressionManager || typeof expressionManager.createExpression !== 'function') return;
  if (wrappedExpressionManagers.has(expressionManager)) return;
  const originalCreateExpression = expressionManager.createExpression.bind(expressionManager);
  expressionManager.createExpression = (data: unknown, definition?: unknown) => {
    if (data instanceof ArrayBuffer) {
      return originalCreateExpression(normalizeCubism3ExpressionBuffer(data), definition);
    }
    if (ArrayBuffer.isView(data)) {
      const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return originalCreateExpression(normalizeCubism3ExpressionBuffer(view.slice().buffer), definition);
    }
    return originalCreateExpression(data, definition);
  };
  wrappedExpressionManagers.add(expressionManager);
}

/** Adapt the native model to the engine's existing controls, without a second
 * canvas, texture upload, SDK checkout, or external shader directory.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
export function installCubismPixiModelRuntime(model: any, suppliedEngine?: CubismExternalEngine): any {
  const internal = model.internalModel;
  const core = internal.coreModel;
  const geometry = new CubismFrameGeometry(core, () => internal.partOpacities);
  const prepare = model.prepareForRender?.bind(model);
  if (prepare) {
    // Parent filters and the render pipe can both prepare the same geometry.
    model.prepareForRender = () => geometry.prepareBounds(prepare,
      !!(model.deltaTime || model._boundsDirty || model._boundsRetryAfterDraw));
    installLive2DRenderPreparation(model, model.prepareForRender);
  }
  if (internal.getDrawableIDs && internal.getDrawableIndex) {
    // The SDK bounds loop otherwise resolves every ID by scanning all IDs.
    const ids: string[] = internal.getDrawableIDs();
    const indices = new Map(ids.map((id, index) => [id, index]));
    internal.getDrawableIDs = () => ids.slice();
    internal.getDrawableIndex = (id: string) => indices.get(id) ?? -1;
  }
  const manager = internal.motionManager;
  let expressionManager = manager.expressionManager;
  installExpressionBlendNormalization(expressionManager);
  let disposed = false;
  let expressionEpoch = 0;
  let expressionKey: string | null = null;
  let sceneTime = 0;
  let nextSceneTime: number | undefined;
  let nextFrameDeltaMs: number | undefined;
  let lastFrameSceneTime = 0;
  const pendingFrameDeltaMs = () => nextSceneTime === undefined || nextFrameDeltaMs === 0
    ? 0 : Math.max(0, nextSceneTime - lastFrameSceneTime) * 1000;
  const frameSdkTimeSeconds = () => (model.elapsedTime + pendingFrameDeltaMs()) / 1000;
  let blink = createBlinkControlState(false);
  const customMotionOwners = new Set<ReadonlySet<string>>();
  const sourceFadeIns = new WeakMap<object, number>();
  const sourceCurveFadeIns = new WeakMap<object, number[]>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  const externalMotions = new Map<string, any>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  const externalExpressions = new Map<string, any>();
  const externalMotionSources = new Map<string, { source: PreparedAssetRef; metadata?: Live2DPerformanceMetadata }>();
  model.getExternalMotionSource = (key: string) => externalMotionSources.get(key);
  let enginePromise: Promise<CubismExternalEngine> | null = suppliedEngine ? Promise.resolve(suppliedEngine) : null;
  let renderedParameters: Float32Array | null = null;
  let bakeTexture: PIXI.RenderTexture | null = null;
  let motionUpdateTime: number | null = null;
  let motionUpdated = false;
  const originalUpdateMotions = internal.updateMotions.bind(internal);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
  internal.updateMotions = (target: any, now: number) => {
    if (motionUpdateTime === now) {
      // The SDK saves the blended motion pose as the next frame's baseline.
      // Blending it again at the same timestamp would finish a paused fade.
      // Keep stage hooks running so parameter edits can still be displayed.
      internal.emit('beforeMotionUpdate');
      internal.emit('afterMotionUpdate');
      return motionUpdated;
    }
    motionUpdateTime = now;
    motionUpdated = originalUpdateMotions(target, now);
    return motionUpdated;
  };
  // The timeline owns idle playback and blink; never let the vendor choose
  // random idle motions or run a second, nondeterministic eye-blink channel.
  internal.eyeBlink = undefined;
  manager.getSoundFile = () => undefined;
  manager.state.shouldOverrideExpression = () => false;
  manager.state.shouldRequestIdleMotion = () => false;
  manager.groups.idle = '__aeon_manual_idle__';
  const { ids: parameterIds, indexById } = cubismParameterTable(core);
  core.getParameterIds = () => parameterIds.slice();
  core.getParameterValues = () => core._parameterValues ?? core.getModel().parameters.values;
  let motionParameters: Float32Array | undefined;
  const rememberMotionPose = () => {
    motionParameters ??= new Float32Array(parameterIds.length);
    motionParameters.set(core.getParameterValues());
  };
  model.getMotionParameterValues = () => motionParameters;
  // Newer Core versions moved render orders from Drawables to Model and
  // include offscreen objects after the drawable entries. The vendor's
  // drawable-only renderer still requires contiguous drawable ranks.
  core.getDrawableRenderOrders = () => {
    const raw = core.getModel();
    if (raw.drawables.renderOrders) return raw.drawables.renderOrders;
    const orders: Int32Array = raw.getRenderOrders();
    const count: number = raw.drawables.count;
    if (orders.length === count) return orders;
    const indices = Array.from({ length: count }, (_, i) => i)
      .sort((a, b) => orders[a] - orders[b]);
    const ranks = new Int32Array(count);
    indices.forEach((index, rank) => { ranks[index] = rank; });
    return ranks;
  };
  Object.defineProperties(internal, {
    parameterValues: { configurable: true, get: () => core.getParameterValues() },
    partOpacities: { configurable: true, get: () => core._partOpacities ?? core.getModel().parts.opacities },
  });
  const configuredBlinkIds = internal.settings.getEyeBlinkParameters?.() ?? [];
  const blinkIds = new Set<string>(configuredBlinkIds.length
    ? configuredBlinkIds.map(parameterId)
    : ['ParamEyeLOpen', 'ParamEyeROpen', 'PARAM_EYE_L_OPEN', 'PARAM_EYE_R_OPEN']);
  const blinkIndices = parameterIds.map((_, index) => index).filter(index => blinkIds.has(parameterIds[index]));

  // Native GL drawing bypasses Pixi's color uniforms. Apply the current pass's
  // opacity here, including its render-group root, without accumulating fades
  // in the SDK color or multiplying the timeline's AlphaFilter a second time.
  const originalRenderLive2D = model.renderLive2D?.bind(model);
  const drawState = new CubismDrawState();
  if (originalRenderLive2D) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
    model.renderLive2D = (renderer: any) => {
      refreshCubismCoreViews(core);
      const color = internal.renderer.getModelColor();
      const worldColor = renderer.globalUniforms.globalUniformData.worldColor ?? 0xffffffff;
      const worldAlpha = (worldColor >>> 24) / 255;
      const groupAlpha = model.renderGroup ? 1 : model.groupAlpha;
      internal.renderer.setModelColor(color.r, color.g, color.b, color.a * groupAlpha * worldAlpha);
      try {
        drawState.draw(renderer.gl, () => originalRenderLive2D(renderer));
      } finally {
        internal.renderer.setModelColor(color.r, color.g, color.b, color.a);
      }
    };
  }

  const writeParameter = (id: string, value: number) => {
    const index = indexById.get(id);
    if (index !== undefined) core.setParameterValueByIndex(index, value);
  };
  // Preserve the previous runtime's authored head/body pose and deterministic
  // breath channel. Vendor idle head/body oscillation would change that pose.
  internal.updateNaturalMovements = () => {
    writeParameter('ParamBreath', 0.5 + 0.5 * Math.sin(sceneTime * Math.PI * 2 / 3.2345));
  };
  const isCustomMotionParameter = (id: string) => {
    for (const owned of customMotionOwners) if (owned.has(id)) return true;
    return false;
  };
  const beforeCoreUpdate = () => {
    const multiplier = evaluateBlinkMultiplier(sceneTime, blink);
    if (blink.enabled) {
      for (const index of blinkIndices) {
        const id = parameterIds[index];
        if (isCustomMotionParameter(id)) continue;
        core.setParameterValueByIndex(index, core.getParameterValueByIndex(index) * multiplier);
      }
    }
    for (const [id, value] of Object.entries(model._characterEntry?.injectedParams ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value)) writeParameter(id, value);
    }
    renderedParameters ??= new Float32Array(parameterIds.length);
    renderedParameters.set(core.getParameterValues());
  };
  internal.on('beforeModelUpdate', beforeCoreUpdate);
  const originalUpdate = model.update.bind(model);
  const evaluatePose = () => {
    core.loadParameters();
    internal.update(model.deltaTime, model.elapsedTime);
    // The SDK just reloaded the motion-only pose. Keep it for the next
    // fade before exposing the rendered pose (which already includes gaze).
    rememberMotionPose();
    if (renderedParameters) core.getParameterValues().set(renderedParameters);
  };
  const advance = (deltaMs: number, snapshotOnly: boolean) => {
    if (disposed || !Number.isFinite(deltaMs) || deltaMs < 0) return;
    refreshCubismCoreViews(core);
    originalUpdate(deltaMs === 0 ? 0 : nextSceneTime === undefined ? deltaMs : pendingFrameDeltaMs());
    sceneTime = nextSceneTime ?? (sceneTime + deltaMs / 1000);
    nextSceneTime = undefined;
    nextFrameDeltaMs = undefined;
    lastFrameSceneTime = sceneTime;
    blink.sceneTimeSeconds = sceneTime;
    try {
      geometry.evaluate(evaluatePose, snapshotOnly);
    } finally {
      // Drawing must not advance simulation a second time.
      model.deltaTime = 0;
    }
  };
  model.update = (deltaMs: number) => advance(deltaMs, false);
  model.updateForSnapshot = (deltaMs: number) => advance(deltaMs, true);
  model.deferSeekGeometry = () => {
    const finish = geometry.deferSeek();
    return (commit: boolean) => {
      if (commit && !disposed) refreshCubismCoreViews(core);
      finish(commit && !disposed);
    };
  };
  const resolveGroup = (key: string): string => {
    if (manager.definitions[key]) return key;
    const leaf = key.split('/').at(-1);
    const matches = Object.keys(manager.definitions).filter((group) => group.split('/').at(-1) === leaf);
    return matches.length === 1 ? matches[0] : key;
  };
  const loadExternalEngine = async (): Promise<CubismExternalEngine> => {
    enginePromise ??= loadCubismEngineModule().then((loaded) => loaded as CubismExternalEngine);
    return enginePromise;
  };
  const registerExternalPerformance = async (
    kind: 'motion' | 'expression',
    runtimeKey: string,
    source: PreparedAssetRef,
    metadata?: Live2DPerformanceMetadata,
  ): Promise<PerformanceCompatibility> => {
    const incompatible = (diagnostic: string): PerformanceCompatibility => ({
      status: 'incompatible', missingParameterIds: [], ignoredParameterIds: [], diagnostics: [diagnostic],
    });
    if (!source.runtimeUri || source.unavailable) return incompatible(`Failed to fetch external ${kind} "${runtimeKey}": runtime URI is unavailable.`);
    if (kind === 'expression' && !expressionManager) {
      const engine = await loadExternalEngine();
      const factory: unknown = Reflect.get(engine, 'CubismExpressionManager');
      if (typeof factory !== 'function') return incompatible('Cubism expression manager is unavailable.');
      expressionManager = Reflect.construct(factory, [manager.settings]);
      installExpressionBlendNormalization(expressionManager);
      manager.expressionManager = expressionManager;
    }
    let bytes: ArrayBuffer;
    try {
      const response = await fetch(source.runtimeUri);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      bytes = await response.arrayBuffer();
    } catch (error) {
      return incompatible(`Failed to fetch external ${kind} "${runtimeKey}": ${String(error)}`);
    }
    try {
      const definition = {
        File: source.source,
        FadeInTime: metadata?.fadeIn ?? 0,
        FadeOutTime: metadata?.fadeOut ?? 0,
        Sound: metadata?.sound,
      };
      const managerValue = kind === 'motion'
        ? manager.createMotion?.(bytes, runtimeKey, definition)
        : expressionManager?.createExpression?.(bytes, undefined);
      let value = managerValue;
      if (!value) {
        const engine = await loadExternalEngine();
        const framework = engine.Live2DCubismFramework;
        const factory = kind === 'motion' ? framework?.CubismMotion : framework?.CubismExpressionMotion;
        const factoryBytes = kind === 'expression' ? normalizeCubism3ExpressionBuffer(bytes) : bytes;
        value = factory?.create?.(factoryBytes, factoryBytes.byteLength);
      }
      if (!value) return incompatible(`Failed to parse external ${kind} "${runtimeKey}": Cubism ${kind} factory is unavailable.`);
      if (metadata?.fadeIn !== undefined) value.setFadeInTime?.(metadata.fadeIn);
      if (metadata?.fadeOut !== undefined) value.setFadeOutTime?.(metadata.fadeOut);
      if (kind === 'motion' && metadata?.loop !== undefined) value.setIsLoop?.(metadata.loop);
      const compatibility = compatibilityForExternal(kind, value, core, metadata);
      if (compatibility.status === 'incompatible') return compatibility;
      model.unregisterExternalPerformance?.(runtimeKey);
      (kind === 'motion' ? externalMotions : externalExpressions).set(runtimeKey, value);
      if (kind === 'motion') externalMotionSources.set(runtimeKey, { source, metadata });
      return compatibility;
    } catch (error) {
      return incompatible(`Failed to parse external ${kind} "${runtimeKey}": ${String(error)}`);
    }
  };
  model.registerExternalMotion = (runtimeKey: string, source: PreparedAssetRef, metadata?: Live2DPerformanceMetadata) =>
    registerExternalPerformance('motion', runtimeKey, source, metadata);
  model.registerExternalExpression = (runtimeKey: string, source: PreparedAssetRef, metadata?: Live2DPerformanceMetadata) =>
    registerExternalPerformance('expression', runtimeKey, source, metadata);
  model.unregisterExternalPerformance = (runtimeKey: string) => {
    const motion = externalMotions.get(runtimeKey);
    const expression = externalExpressions.get(runtimeKey);
    if (motion && queueEntries(manager.queueManager).some((entry) => entry?._motion === motion)) manager.stopAllMotions();
    if (expression && expressionManager) {
      if (queueEntries(expressionManager.queueManager).some((entry) => entry?._motion === expression)) {
        expressionManager.stopAllExpressions();
      }
      if (expressionManager.currentExpression === expression) expressionManager.resetExpression();
    }
    externalMotionSources.delete(runtimeKey);
    externalMotions.delete(runtimeKey);
    externalExpressions.delete(runtimeKey);
  };
  model.getExternalPerformanceKeys = (kind?: 'motion' | 'expression'): string[] => {
    if (kind === 'motion') return [...externalMotions.keys()];
    if (kind === 'expression') return [...externalExpressions.keys()];
    return [...new Set([...externalMotions.keys(), ...externalExpressions.keys()])];
  };
  model.preloadMotion = (group: string, index = 0) => {
    const external = externalMotions.get(group);
    return external ? Promise.resolve(external) : manager.loadMotion(resolveGroup(group), index);
  };
  model.getMotionDuration = (group: string, index = 0) => {
    const external = externalMotions.get(group);
    if (external) return external._motionData?.duration ?? external.getDuration?.() ?? 0;
    const motion = manager.motionGroups[resolveGroup(group)]?.[index];
    return motion?._motionData?.duration ?? motion?.getDuration?.() ?? 0;
  };
  model.stopAllMotions = () => {
    motionUpdateTime = null;
    manager.stopAllMotions();
    manager.playing = false;
    for (const parallel of internal.parallelMotionManager ?? []) parallel.stopAllMotions?.();
  };
  model.startMotion = async (
    key: string,
    index = 0,
    priority = 3,
    offsetSeconds = 0,
    fadeInSeconds?: number,
    isCurrent: () => boolean = () => true,
  ) => {
    const external = externalMotions.get(key);
    if (external) {
      if (disposed || !isCurrent()) return false;
      if (!sourceFadeIns.has(external) && typeof external.getFadeInTime === 'function') {
        sourceFadeIns.set(external, external.getFadeInTime());
      }
      const override = typeof fadeInSeconds === 'number' && Number.isFinite(fadeInSeconds) && fadeInSeconds >= 0;
      if (override) {
        external.setFadeInTime?.(fadeInSeconds);
      } else if (sourceFadeIns.has(external)) {
        external.setFadeInTime?.(sourceFadeIns.get(external));
      }
      const externalCurves = external._motionData?.curves;
      const externalCurveList: { fadeInTime: number }[] = Array.isArray(externalCurves)
        ? externalCurves
        : Array.from({ length: externalCurves?.getSize?.() ?? 0 }, (_, i) => externalCurves.at(i));
      if (externalCurveList.length > 0) {
        if (!sourceCurveFadeIns.has(external)) sourceCurveFadeIns.set(external, externalCurveList.map((curve) => curve.fadeInTime));
        externalCurveList.forEach((curve, i) => {
          curve.fadeInTime = override ? -1 : sourceCurveFadeIns.get(external)![i];
        });
      }
      model.stopAllMotions();
      const queue = manager.queueManager;
      const handle = queue?.startMotion?.(external, false);
      const entry = queueEntries(queue).find((candidate) => candidate?._motion === external)
        ?? queue?.getCubismMotionQueueEntry?.(handle);
      if (!entry) return false;
      const now = frameSdkTimeSeconds();
      external.setupMotionQueueEntry?.(entry, now);
      const start = now - Math.max(0, Number.isFinite(offsetSeconds) ? offsetSeconds : 0);
      entry.setStartTime?.(start);
      entry.setFadeInStartTime?.(start);
      if (!external.isLoop?.()) entry.setEndTime?.(start + model.getMotionDuration(key, index));
      entry.setLastCheckEventSeconds?.(start);
      manager.playing = true;
      if (manager.state) {
        manager.state.currentGroup = key;
        manager.state.currentIndex = index;
        manager.state.currentPriority = priority;
      }
      return true;
    }
    const group = resolveGroup(key);
    const motion = await model.preloadMotion(group, index);
    if (!motion || disposed || !isCurrent()) return false;
    if (!sourceFadeIns.has(motion)) sourceFadeIns.set(motion, motion.getFadeInTime());
    const override = typeof fadeInSeconds === 'number' && Number.isFinite(fadeInSeconds) && fadeInSeconds >= 0;
    motion.setFadeInTime(override ? fadeInSeconds : sourceFadeIns.get(motion));
    // Per-curve fades take precedence over the motion fade in the SDK.
    const curves = motion._motionData?.curves;
    const curveList = Array.isArray(curves) ? curves : Array.from({ length: curves?.getSize?.() ?? 0 }, (_, i) => curves.at(i));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
    if (!sourceCurveFadeIns.has(motion)) sourceCurveFadeIns.set(motion, curveList.map((curve: any) => curve.fadeInTime));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
    curveList.forEach((curve: any, i: number) => {
      curve.fadeInTime = override ? -1 : sourceCurveFadeIns.get(motion)![i];
      curve.fadeOutTime = 0;
    });
    motion.setFadeOutTime(0);
    motion.setOffsetTime(0);
    model.stopAllMotions();
    const started = await manager.startMotion(group, index, priority, { loop: false, resetExpression: false });
    if (!started || disposed || !isCurrent()) return false;
    const entry = queueEntries(manager.queueManager).find((candidate) => candidate?._motion === motion);
    if (!entry) {
      model.stopAllMotions();
      return false;
    }
    const now = frameSdkTimeSeconds();
    motion.setupMotionQueueEntry(entry, now);
    const start = now - Math.max(0, Number.isFinite(offsetSeconds) ? offsetSeconds : 0);
    entry.setStartTime(start);
    entry.setFadeInStartTime(start);
    entry.setEndTime?.(start + model.getMotionDuration(group, index));
    entry.setLastCheckEventSeconds(start);
    return true;
  };
  const setExpression = async (
    key: string | null,
    elapsedSeconds?: number,
    previousExpressionKey?: string | null,
    isCurrent: () => boolean = () => true,
  ) => {
    // The character API and inspector use an empty string to clear expressions.
    key = key || null;
    const epoch = ++expressionEpoch;
    expressionKey = key;
    if (!isCurrent()) return;
    if (!expressionManager) return;
    expressionManager.reserveExpressionIndex = -1;
    if (key === null || elapsedSeconds !== undefined) {
      expressionManager.stopAllExpressions();
      expressionManager.currentExpression = expressionManager.defaultExpression;
      expressionManager.resetExpression();
    }
    if (key === null) return;
    const now = frameSdkTimeSeconds();
    let previous: object | null = null;
    if (Number.isFinite(elapsedSeconds) && previousExpressionKey && previousExpressionKey !== key) {
      const previousIndex = expressionManager.getExpressionIndex(previousExpressionKey);
      previous = externalExpressions.get(previousExpressionKey)
        ?? (previousIndex >= 0 ? await expressionManager.loadExpression(previousIndex) : null);
      if (disposed || epoch !== expressionEpoch || !isCurrent()) return;
      if (previous) {
        expressionManager.currentExpression = previous;
        expressionManager.restoreExpression();
        for (const entry of queueEntries(expressionManager.queueManager)) {
          if (entry._motion !== previous) continue;
          entry._motion.setupMotionQueueEntry(entry, now);
          const start = now - Math.max(0, elapsedSeconds!) - Math.max(0, entry._motion.getFadeInTime());
          entry.setStartTime(start);
          entry.setFadeInStartTime(start);
        }
      }
    }
    const restoreQueueTime = (expression: object, elapsed: number) => {
      for (const entry of queueEntries(expressionManager.queueManager)) {
        if (entry._motion === expression) {
          entry._motion.setupMotionQueueEntry(entry, now);
          entry.setStartTime(now - elapsed);
          entry.setFadeInStartTime(now - elapsed);
        } else if (entry._motion === previous) {
          entry.startFadeOut(entry._motion.getFadeOutTime(), now - elapsed);
        }
      }
    };
    const external = externalExpressions.get(key);
    if (external) {
      const queue = expressionManager.queueManager;
      expressionManager.currentExpression = external;
      const handle = queue?.startMotion?.(external, false);
      const entry = queueEntries(queue).find((candidate) => candidate?._motion === external)
        ?? queue?.getCubismMotionQueueEntry?.(handle);
      if (entry) {
        external.setupMotionQueueEntry?.(entry, now);
        const elapsed = elapsedSeconds === undefined ? 0 : Number.isFinite(elapsedSeconds)
          ? Math.max(0, elapsedSeconds!) : Math.max(0, external.getFadeInTime?.() ?? 0);
        entry.setStartTime?.(now - elapsed);
        entry.setFadeInStartTime?.(now - elapsed);
        if (previous) restoreQueueTime(external, elapsed);
      }
      return;
    }
    const index = expressionManager.getExpressionIndex(key);
    if (index < 0) return;
    const expression = await expressionManager.loadExpression(index);
    if (disposed || epoch !== expressionEpoch || !expression || !isCurrent()) return;
    if (expressionManager.currentExpression === expression) expressionManager.restoreExpression();
    else await expressionManager.setExpression(index);
    if (disposed || epoch !== expressionEpoch || !isCurrent()) return;
    if (elapsedSeconds !== undefined) {
      // A legacy state without a start timestamp requests the final latch.
      // Keep queue timestamps finite so subsequent playback remains valid.
      const elapsed = Number.isFinite(elapsedSeconds)
        ? Math.max(0, elapsedSeconds)
        : Math.max(0, expression.getFadeInTime());
      restoreQueueTime(expression, elapsed);
    }
  };
  model.setExpression = (key: string | null) => {
    void setExpression(key).catch((error) => { if (!disposed) console.warn('[Live2D] Expression load failed:', error); });
  };
  model.setExpressionForSeek = setExpression;
  model.setBlink = (enabled: boolean, intervalMs = 4000, at = sceneTime, startTime?: number, range?: number) => {
    blink = {
      enabled,
      intervalMs,
      intervalRangeMs: range ?? blink.intervalRangeMs,
      sceneTimeSeconds: at,
      startTimeSeconds: startTime ?? (enabled && !blink.enabled ? at : blink.startTimeSeconds),
    };
    sceneTime = at;
  };
  model.claimCustomMotionParameters = (parameterIds: readonly string[]): (() => void) => {
    const owned = new Set(parameterIds);
    customMotionOwners.add(owned);
    return () => { customMotionOwners.delete(owned); };
  };
  model.setSceneTime = (time: number, deltaMs?: number) => {
    if (!Number.isFinite(time)) return;
    nextSceneTime = Math.max(0, time);
    nextFrameDeltaMs = deltaMs;
  };
  model.syncInputParameters = () => { refreshCubismCoreViews(core); geometry.sync(); };
  model.captureRuntimeSnapshot = (_id: string, motionStartTime?: number): ModelSnapshot | null => {
    refreshCubismCoreViews(core);
    const captured = captureModelSnapshot(_id, model, motionStartTime, motionParameters);
    if (captured) captured.expression = { key: expressionKey };
    return captured;
  };
  model.applyRuntimeSnapshot = (snapshot: Pick<ModelSnapshot, 'params' | 'motionParams' | 'opacities'>) => {
    motionUpdateTime = null;
    refreshCubismCoreViews(core);
    const baseline = snapshot.motionParams ?? snapshot.params;
    if (baseline) core.getParameterValues().set(baseline.subarray(0, core.getParameterCount()));
    if (snapshot.opacities) internal.partOpacities.set(snapshot.opacities.subarray(0, internal.partOpacities.length));
    core.saveParameters();
    rememberMotionPose();
    if (snapshot.motionParams) core.getParameterValues().set(snapshot.params.subarray(0, core.getParameterCount()));
    geometry.sync();
  };
  model.restoreAtSceneTime = async (input: Live2DSeekRestoreInput): Promise<Live2DSeekRestoreResult> => {
    const isCurrent = input.isCurrent ?? (() => true);
    if (!isCurrent()) return { status: 'cancelled', tierUsed: 'unsupported' };
    model.stopAllMotions();
    // Native Cubism queues already support an absolute offset by setting the
    // queue entry's start timestamp. Keep the scene clock at the target while
    // restoring so natural channels (breath/blink) and the first geometry pass
    // are evaluated at the requested scene time. This is O(1) for any offset;
    // replaying 60Hz updates here made late seeks linearly expensive.
    sceneTime = Math.max(0, input.targetSceneTime);
    nextSceneTime = undefined;
    nextFrameDeltaMs = undefined;
    lastFrameSceneTime = sceneTime;
    blink.sceneTimeSeconds = sceneTime;
    if (internal.focusController) manageRuntimeFocusAnimations([internal.focusController], 'stop');
    resetCubismStateForRestore(internal, core);
    const baseline = input.handoffSnapshot ?? input.idleSnapshot ?? input.snapshot;
    if (baseline) model.applyRuntimeSnapshot(baseline);
    const focus = internal?.focusController;
    focus?.focus?.(input.focus?.[0] ?? 0, input.focus?.[1] ?? 0, true);
    const motionOffset = input.motion && Number.isFinite(input.motion.offset)
      ? Math.max(0, input.motion.offset)
      : 0;
    const started = !input.motion || await (input.isCurrent
      ? model.startMotion(
          input.motion.key,
          0,
          input.motion.priority ?? 3,
          motionOffset,
          input.motion.fadeInSeconds,
          isCurrent,
        )
      : model.startMotion(
          input.motion.key,
          0,
          input.motion.priority ?? 3,
          motionOffset,
          input.motion.fadeInSeconds,
        ));
    if (!isCurrent()) return { status: 'cancelled', tierUsed: 'unsupported' };
    const key = input.expression !== undefined
      ? input.expression?.key ?? null
      : input.snapshot?.expression?.key ?? null;
    const expressionElapsed = input.expression?.elapsedSeconds;
    await setExpression(key, expressionElapsed ?? Number.POSITIVE_INFINITY, undefined, isCurrent);
    if (!isCurrent()) return { status: 'cancelled', tierUsed: 'unsupported' };
    // `startMotion` and `setExpression` have already installed their absolute
    // queue offsets. One zero-delta update commits both queues and runs the
    // normal state hooks without simulating every elapsed frame.
    model.update(0);
    return {
      status: started ? 'restored' : 'fallback',
      tierUsed: started ? 'native' : 'snapshot-forward',
      diagnostics: started
        ? []
        : [`Motion "${input.motion?.key}" was not available.`],
    };
  };
  model.renderForBake = (renderer: PIXI.Renderer | null, target?: PIXI.RenderTexture) => {
    if (!renderer?.render) return;
    if (!target) {
      bakeTexture ??= PIXI.RenderTexture.create({ width: 512, height: 512 });
      target = bakeTexture;
    }
    renderer.render({ container: model, target, clear: true });
  };
  const originalDestroy = model.destroy.bind(model);
  model.destroy = (options?: Parameters<Live2DModel['destroy']>[0]) => {
    if (disposed) return;
    disposed = true;
    if (internal.focusController) manageRuntimeFocusAnimations([internal.focusController], 'stop');
    expressionEpoch++;
    externalMotions.clear();
    externalMotionSources.clear();
    externalExpressions.clear();
    customMotionOwners.clear();
    internal.off('beforeModelUpdate', beforeCoreUpdate);
    drawState.release();
    bakeTexture?.destroy(true);
    bakeTexture = null;
    originalDestroy(options);
  };
  return model;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cubism SDK internals are versioned dynamic objects; keeping this boundary opaque preserves Cubism 2/3 fallback compatibility.
export async function createCubismPixiModel(modelUrl: string, options: Live2DModelCreateOptions): Promise<any> {
  const engine = await loadCubismEngineModule();
  const modelOptions = { ...options, autoUpdate: false, autoFocus: false, autoHitTest: false, idleMotionGroup: '__aeon_manual_idle__', eyeBlink: false };
  const model = new engine.Live2DModel(modelOptions);
  // The vendor preserves an embedded `url`, which can be a stale export path
  // or just a filename. Set the actual entry URL before settings resolve any
  // moc, texture, physics, motion or expression references.
  model.once('settingsJSONLoaded', (json: { url?: string }) => { json.url = modelUrl; });
  await engine.Live2DFactory.setupLive2DModel(model, modelUrl, modelOptions);
  // pixi-live2d-display normally installs this resolver while loading a
  // resource, but adapter-created instances can expose raw settings without
  // it. Motion3 cache conversion must resolve relative `File` entries against
  // the model3.json URL or it will permanently miss and use the native queue.
  const settings = model.internalModel?.settings as { resolveURL?: (file: string) => string } | undefined;
  if (settings && typeof settings.resolveURL !== 'function') {
    try {
      settings.resolveURL = (file: string) => {
        try {
          const normalizedFile = file.replaceAll('\\', '/');
          // Keep filesystem model paths usable in native/Electron loads where
          // the SDK has not converted the Windows path to an asset URL yet.
          if (/^[A-Za-z]:[\\/]/.test(modelUrl)) {
            const normalized = modelUrl.replaceAll('\\', '/');
            return `${normalized.slice(0, normalized.lastIndexOf('/') + 1)}${normalizedFile}`;
          }
          return new URL(normalizedFile, modelUrl).toString();
        } catch {
          return file;
        }
      };
    } catch {
      // Some SDK builds expose a sealed settings object; native fallback stays available.
    }
  }
  await loadCubismModelDisplayInfo(model);
  return installCubismPixiModelRuntime(model, engine);
}
