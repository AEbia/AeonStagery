/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScriptEngine from '../engine/ScriptEngine';
import { customAnimHost } from '../engine/CustomAnimHost';
import { stageManager } from '../engine/StageManager';
import { subtitleRenderer } from '../engine/SubtitleRenderer';
import { textLayerManager } from '../engine/TextLayerManager';
import { preBakeDaemon } from '../engine/daemons/PreBakeDaemon';
import { RuntimeAssetResolver } from '../engine/coordinators/RuntimeAssetResolver';
import { diffSceneReload, hasOnlyDirectSeekModels, sceneAuxSignature } from '../engine/coordinators/SceneReloadDiff';
import { ScenePrewarmer, resolveResourceMotionKey } from '../engine/coordinators/ScenePrewarmer';
import { EnvironmentLayerCoordinator } from '../engine/coordinators/EnvironmentLayerCoordinator';
import { GraphicLayerCoordinator } from '../engine/coordinators/GraphicLayerCoordinator';
import { VisualLightingCoordinator } from '../engine/coordinators/VisualLightingCoordinator';
import { SCENE_SCHEMA_VERSION, type PreparedCompiledScene } from '../api/types/semantic-scene';
import type { RuntimeTimelineScene } from '../engine/RuntimeTimelineScene';
import type { EnvironmentLayerRenderState } from '../engine/environmentLayerModel';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RuntimeAssetResolver', () => {
  it('normalizes leading slashes for standard roots and resolves project-relative URLs', () => {
    const resolver = new RuntimeAssetResolver();
    resolver.setBasePath('D:/projects/demo');

    expect(resolver.getBasePath()).toBe('D:/projects/demo');
    expect(resolver.normalizePath('/images/poster.png')).toBe('images/poster.png');
    expect(resolver.normalizePath('/custom/file.png')).toBe('/custom/file.png');
    expect(resolver.resolvePath('./images/poster.png')).toBe('asset://localhost/D:/projects/demo/images/poster.png');
    expect(resolver.resolvePath('asset://localhost/already.png')).toBe('asset://localhost/already.png');
    expect(() => resolver.resolvePath('@mount/lib/bg.png')).toThrow(/asynchronous project resolution/);
  });

  it('creates an anonymous preloaded audio element', () => {
    const resolver = new RuntimeAssetResolver();
    const audio = resolver.createRuntimeAudio('asset://localhost/voice.mp3');

    expect(audio.tagName).toBe('AUDIO');
    expect(audio.crossOrigin).toBe('anonymous');
    expect(audio.preload).toBe('auto');
    expect(audio.src).toContain('voice.mp3');
  });
});

describe('SceneReloadDiff', () => {
  function makeScene(overrides: Partial<RuntimeTimelineScene> = {}): RuntimeTimelineScene {
    return {
      sceneId: 'scene-a',
      meta: { title: 'Scene A', characters: [] },
      timeline: [
        { _id: 'a1', time: 1, action: 'dialogue', params: { text: 'one', duration: 1 } },
        { _id: 'a2', time: 5, action: 'dialogue', params: { text: 'two', duration: 2 } },
      ],
      ...overrides,
    };
  }

  it('detects identical reloads and computes earliest invalidation time on edits', () => {
    const first = makeScene();
    const initial = diffSceneReload(
      { scene: null, actionSignatures: null, auxSignature: null, durationOverride: undefined },
      first,
      10,
    );
    expect(initial.isSameScene).toBe(false);
    expect(initial.unchanged).toBe(false);
    expect(initial.auxSignature).toBe(sceneAuxSignature(first));

    const identical = diffSceneReload(
      {
        scene: first,
        actionSignatures: initial.actionSignatures,
        auxSignature: initial.auxSignature,
        durationOverride: 10,
      },
      makeScene(),
      10,
    );
    expect(identical.isSameScene).toBe(true);
    expect(identical.unchanged).toBe(true);

    const edited = makeScene({
      timeline: [
        { _id: 'a1', time: 1, action: 'dialogue', params: { text: 'one', duration: 1 } },
        { _id: 'a2', time: 5, action: 'dialogue', params: { text: 'two', duration: 4 } },
      ],
    });
    const afterEdit = diffSceneReload(
      {
        scene: first,
        actionSignatures: initial.actionSignatures,
        auxSignature: initial.auxSignature,
        durationOverride: 10,
      },
      edited,
      10,
    );
    expect(afterEdit.isSameScene).toBe(true);
    expect(afterEdit.unchanged).toBe(false);
    expect(afterEdit.invalidationTime).toBeCloseTo(4.999, 6);
  });

  it('reports direct-seek eligibility only when all characters use available Cubism 3+ models', () => {
    const emptyScene: PreparedCompiledScene = {
      kind: 'prepared-compiled-scene',
      sceneId: 'empty',
      sourceSchemaVersion: SCENE_SCHEMA_VERSION,
      durationSeconds: 5,
      meta: { title: 'Empty' },
      actions: [],
    };
    expect(hasOnlyDirectSeekModels(emptyScene)).toBe(false);

    const cubism3Scene: PreparedCompiledScene = {
      ...emptyScene,
      actions: [{
        id: 'add-1',
        time: 0,
        action: 'addCharacter',
        source: { statementId: 'stmt-1', outputKey: 'addCharacter' },
        params: {
          id: 'hero',
          model: {
            source: 'figure/hero/hero.model3.json',
            runtimeUri: 'asset://localhost/figure/hero/hero.model3.json',
            unavailable: false,
          },
        },
      }],
    };
    expect(hasOnlyDirectSeekModels(cubism3Scene)).toBe(true);

    const cubism2Scene: PreparedCompiledScene = {
      ...emptyScene,
      actions: [{
        id: 'add-1',
        time: 0,
        action: 'addCharacter',
        source: { statementId: 'stmt-1', outputKey: 'addCharacter' },
        params: {
          id: 'hero',
          model: {
            source: 'figure/hero/hero.model.json',
            runtimeUri: 'asset://localhost/figure/hero/hero.model.json',
            unavailable: false,
          },
        },
      }],
    };
    expect(hasOnlyDirectSeekModels(cubism2Scene)).toBe(false);
  });
});

describe('ScenePrewarmer', () => {
  it('resolves resource motion keys and skips already-loaded models during prewarm', async () => {
    expect(resolveResourceMotionKey(' wave ')).toBe('wave');
    expect(resolveResourceMotionKey({ kind: 'resource', key: ' smile ' })).toBe('smile');
    expect(resolveResourceMotionKey({ kind: 'custom', key: 'ignored' })).toBe('');

    const preloadModel = vi.fn().mockResolvedValue(undefined);
    const live2D = {
      matchesLoadedModel: vi.fn((id: string) => id === 'kept'),
      preloadModel,
      getCharacterInfo: vi.fn().mockReturnValue(null),
      sampleMotion: vi.fn().mockResolvedValue({ status: 'unsupported' as const }),
    };
    const cache = { ensure: vi.fn(), size: 0 };
    const logger = { trace: vi.fn(), debug: vi.fn(), warn: vi.fn() };
    const prewarmer = new ScenePrewarmer(live2D, cache, logger);

    await prewarmer.prewarmModels(
      {
        sceneId: 's1',
        meta: { title: 's1' },
        timeline: [
          { _id: '1', time: 0, action: 'addCharacter', params: { id: 'kept', model: 'kept.model3.json' } },
          { _id: '2', time: 1, action: 'addCharacter', params: { id: 'fresh', model: 'fresh.model3.json' } },
        ],
      },
      async (p) => `asset:///${p}`,
    );

    expect(preloadModel).toHaveBeenCalledTimes(1);
    expect(preloadModel).toHaveBeenCalledWith('fresh', 'asset:///fresh.model3.json');
  });
});

describe('EnvironmentLayerCoordinator', () => {
  it('deduplicates playback failures per layer image signature and retries on syncProxies', async () => {
    const renderEnvironmentLayer = vi.fn().mockRejectedValue(new Error('missing bg'));
    const stage = {
      applyEnvironmentLayerTransform: vi.fn(),
      clearEnvironmentLayer: vi.fn(),
      renderEnvironmentLayer,
    };
    const logger = { error: vi.fn() };
    const coordinator = new EnvironmentLayerCoordinator(stage, logger);
    coordinator.resetProxies();

    const layer: EnvironmentLayerRenderState = {
      layerId: 'background',
      images: [{ image: 'bg.png', weight: 1 }],
      x: 0.5,
      y: 0.5,
      scale: 1,
      rotation: 0,
      opacity: 1,
      z: 0,
    };
    const layers = new Map([['background', layer]]);
    const camera = { position: { x: 960, y: 540 }, zoom: 1 };

    await coordinator.sync(layers, camera, false, (p) => p);
    await coordinator.sync(layers, camera, false, (p) => p);
    expect(renderEnvironmentLayer).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);

    await expect(coordinator.sync(layers, camera, true, (p) => p)).rejects.toThrow('missing bg');
    expect(renderEnvironmentLayer).toHaveBeenCalledTimes(2);
  });
});

describe('GraphicLayerCoordinator', () => {
  it('invalidates image reconciliation and clears custom animations when materialization fails', async () => {
    const invalidateImageReconciliation = vi.fn();
    const clearCustom = vi.fn();
    const coordinator = new GraphicLayerCoordinator(
      {
        invalidateImageReconciliation,
        beginImageReconciliation: vi.fn().mockReturnValue(7),
        materializeImage: vi.fn().mockRejectedValue(new Error('decode failed')),
        getImageLoadError: vi.fn().mockReturnValue(null),
        reportImageError: vi.fn().mockReturnValue('decode failed'),
        updateImages: vi.fn(),
      },
      { reconcileLayers: vi.fn() },
      { clear: clearCustom },
      { emit: vi.fn() },
      { warn: vi.fn(), error: vi.fn() },
    );

    await expect(coordinator.sync({
      scene: { sceneId: 'g1', meta: { title: 'g1' }, timeline: [] },
      time: 1,
      computeLayers: () => ({
        images: new Map([['img1', {
          id: 'img1',
          file: 'images/a.png',
          position: [0.5, 0.5],
          scale: 1,
          rotation: 0,
          opacity: 1,
          zIndex: 1,
          config: {},
        }]]),
        textLayers: new Map(),
      }),
      getCamera: () => ({ position: { x: 960, y: 540 }, zoom: 1 }),
      resolvePathAsync: async (p) => `asset:///${p}`,
    })).rejects.toThrow('decode failed');

    expect(invalidateImageReconciliation).toHaveBeenCalledTimes(1);
    expect(clearCustom).toHaveBeenCalledTimes(1);
  });

  it('aborts stale custom animations without failing when superseded mid-resolvePathAsync', async () => {
    let current = true;
    const reconcileAtTime = vi.fn().mockResolvedValue(undefined);
    const invalidateImageReconciliation = vi.fn();
    const clearCustom = vi.fn();
    const emit = vi.fn();
    const resolvePathAsync = vi.fn(async (file: string) => {
      if (file === 'anim-1.html') {
        current = false;
        return 'asset:///anim-1.html';
      }
      throw new Error(`unexpected resolve for ${file}`);
    });

    const coordinator = new GraphicLayerCoordinator(
      { invalidateImageReconciliation },
      { reconcileLayers: vi.fn() },
      { clear: clearCustom, reconcileAtTime },
      { emit },
      { warn: vi.fn(), error: vi.fn() },
    );

    await expect(coordinator.sync({
      scene: {
        sceneId: 'old-scene',
        meta: { title: 'Old scene' },
        timeline: [
          { _id: 'a1', time: 0, action: 'playCustomAnimation', params: { file: 'anim-1.html', duration: 5 } },
          { _id: 'a2', time: 0, action: 'playCustomAnimation', params: { file: 'anim-2-broken.html', duration: 5 } },
        ],
      },
      time: 1,
      isCurrent: () => current,
      computeLayers: () => ({ images: new Map(), textLayers: new Map() }),
      getCamera: () => ({ position: { x: 960, y: 540 }, zoom: 1 }),
      resolvePathAsync,
    })).resolves.toBeUndefined();

    expect(resolvePathAsync).toHaveBeenCalledTimes(1);
    expect(resolvePathAsync).toHaveBeenCalledWith('anim-1.html');
    expect(reconcileAtTime).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(invalidateImageReconciliation).not.toHaveBeenCalled();
    expect(clearCustom).not.toHaveBeenCalled();
  });

  it('does not reject a queued new-scene seek when an old scene switches mid-custom-animation resolve', async () => {
    const engine = new ScriptEngine();
    vi.spyOn(subtitleRenderer, 'preloadPreparedScene').mockResolvedValue(undefined);
    vi.spyOn(subtitleRenderer, 'clear').mockImplementation(() => {});
    vi.spyOn(subtitleRenderer, 'hideDialogue').mockReturnValue(null);
    vi.spyOn(subtitleRenderer, 'setDialogueVisibility').mockImplementation(() => {});
    vi.spyOn(textLayerManager, 'clearAll').mockImplementation(() => {});
    vi.spyOn(textLayerManager, 'reconcileLayers').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'dispose').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'detach').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'attach').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'triggerColdScan').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'notifyEditPosition').mockImplementation(() => {});
    const reconcileAtTime = vi.spyOn(customAnimHost, 'reconcileAtTime').mockResolvedValue(undefined);
    vi.spyOn(customAnimHost, 'clear').mockImplementation(() => {});
    vi.spyOn(stageManager, 'updateImages').mockImplementation(() => {});
    vi.spyOn(stageManager, 'clearEnvironmentLayers').mockImplementation(() => {});
    vi.spyOn(stageManager, 'clearImages').mockImplementation(() => {});

    let releaseFirstAnim!: (value: string) => void;
    let firstAnimStarted!: () => void;
    const firstAnimGate = new Promise<void>((resolve) => { firstAnimStarted = resolve; });
    const resolvePathAsync = vi.spyOn(
      engine as unknown as { resolvePathAsync(path: string): Promise<string> },
      'resolvePathAsync',
    ).mockImplementation((file: string) => {
      if (file === 'old-anim-1.html') {
        firstAnimStarted();
        return new Promise<string>((resolve) => { releaseFirstAnim = resolve; });
      }
      if (file === 'old-anim-2-broken.html') {
        return Promise.reject(new Error('old animation asset missing'));
      }
      return Promise.resolve(`asset:///${file}`);
    });

    const oldScene: PreparedCompiledScene = {
      kind: 'prepared-compiled-scene',
      sceneId: 'scene-old',
      sourceSchemaVersion: SCENE_SCHEMA_VERSION,
      durationSeconds: 5,
      meta: { title: 'Old scene', characters: [] },
      actions: [
        {
          id: 'old-1',
          time: 0,
          action: 'playCustomAnimation',
          source: { statementId: 's1', outputKey: 'playCustomAnimation' },
          params: { file: 'old-anim-1.html', duration: 5 },
        },
        {
          id: 'old-2',
          time: 0,
          action: 'playCustomAnimation',
          source: { statementId: 's2', outputKey: 'playCustomAnimation' },
          params: { file: 'old-anim-2-broken.html', duration: 5 },
        },
      ],
    };

    const newScene: PreparedCompiledScene = {
      kind: 'prepared-compiled-scene',
      sceneId: 'scene-new',
      sourceSchemaVersion: SCENE_SCHEMA_VERSION,
      durationSeconds: 5,
      meta: { title: 'New scene', characters: [] },
      actions: [
        {
          id: 'new-1',
          time: 0,
          action: 'playCustomAnimation',
          source: { statementId: 's3', outputKey: 'playCustomAnimation' },
          params: { file: 'new-anim.html', duration: 5 },
        },
      ],
    };

    try {
      const oldLoad = engine.loadPreparedScene(oldScene);
      await firstAnimGate;

      const newLoad = engine.loadPreparedScene(newScene);
      // Let newScene progress until it queues its seek behind oldScene's active seek.
      await vi.waitFor(() => expect((engine as any).currentScene?.sceneId).toBe('scene-new'));

      releaseFirstAnim('asset:///old-anim-1.html');

      await expect(newLoad).resolves.toBeUndefined();
      await expect(oldLoad).resolves.toBeUndefined();
      expect(resolvePathAsync).not.toHaveBeenCalledWith('old-anim-2-broken.html');
      expect(reconcileAtTime).toHaveBeenLastCalledWith([
        expect.objectContaining({ key: 'new-1', file: 'asset:///new-anim.html' }),
      ]);
    } finally {
      engine.destroy();
    }
  });
});

describe('VisualLightingCoordinator', () => {
  it('derives default lighting snapshot when no scene is loaded and clears composite when visual sync is inactive', () => {
    const snapshot = { preset: { name: 'normal', intensity: 0 } } as any;
    const deriveLightingSnapshotAtTime = vi.fn().mockReturnValue(snapshot);
    const applySnapshot = vi.fn();
    const clearAll = vi.fn();
    const apply = vi.fn();

    const coordinator = new VisualLightingCoordinator(
      { deriveLightingSnapshotAtTime, applySnapshot },
      { clearAll, apply },
    );

    coordinator.syncLighting(null, 2);
    expect(deriveLightingSnapshotAtTime).toHaveBeenCalledWith(2, [], null);
    expect(applySnapshot).toHaveBeenCalledWith(snapshot);

    coordinator.syncVisual(null, 2);
    expect(clearAll).toHaveBeenCalledWith(null);
    expect(apply).not.toHaveBeenCalled();
  });
});
