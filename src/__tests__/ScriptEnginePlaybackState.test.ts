/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import gsap from 'gsap';
import { Container, ObservablePoint } from 'pixi.js';
import ScriptEngine from '../engine/ScriptEngine';
import { live2DManager } from '../engine/Live2DManager';
import { Live2DModelResources } from '../engine/Live2DModelResources';
import { SnapshotStore } from '../engine/SnapshotStore';
import * as runtimeAdapter from '../engine/Live2DRuntimeAdapter';
import { mockAdapter, mockControls } from './helpers/mockLive2DRuntimeAdapter';
import { live2DStageState } from './helpers/live2DStageState';
import { PlaybackAdapter } from '../api/adapters/PlaybackAdapter';
import { PlaybackStore } from '../ui/store/PlaybackStore';
import { subtitleRenderer } from '../engine/SubtitleRenderer';
import { textLayerManager } from '../engine/TextLayerManager';
import { stageManager } from '../engine/StageManager';
import { preBakeDaemon } from '../engine/daemons/PreBakeDaemon';
import { SemanticScenePipeline } from '../services/semantic-scene/SemanticScenePipeline';
import type { CurrentSceneDocument } from '../api/types/semantic-scene';

describe('ScriptEngine playback state synchronization', () => {
  let engine: ScriptEngine;
  let store: PlaybackStore;
  let adapter: PlaybackAdapter;

  beforeEach(() => {
    vi.spyOn(subtitleRenderer, 'preloadPreparedScene').mockResolvedValue(undefined);
    vi.spyOn(subtitleRenderer, 'clear').mockImplementation(() => {});
    vi.spyOn(textLayerManager, 'clearAll').mockImplementation(() => {});
    vi.spyOn(stageManager, 'updateImages').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'attach').mockImplementation(() => {});
    vi.spyOn(preBakeDaemon, 'triggerColdScan').mockImplementation(() => {});
    vi.stubGlobal('requestAnimationFrame', vi.fn().mockReturnValue(1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    engine = new ScriptEngine();
    store = new PlaybackStore();
    adapter = new PlaybackAdapter(store, engine as any);
  });

  afterEach(() => {
    adapter.dispose();
    engine.destroy();
    gsap.globalTimeline.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function loadScene(title = 'Playback state') {
    const document: CurrentSceneDocument = {
      schemaVersion: 5,
      sceneId: 'playback-state-scene',
      meta: { title, resolution: [1920, 1080], fps: 60, durationSeconds: 10 },
      statements: [],
    };
    const pipeline = new SemanticScenePipeline({
      resolveAsset: async (source) => source,
    });
    const { prepared } = await pipeline.processDocument(document);
    await engine.loadPreparedScene(prepared);
  }

  function mockCharacterPlayback() {
    const controls = mockControls();
    vi.spyOn(live2DManager, 'preloadModel').mockResolvedValue(undefined);
    vi.spyOn(runtimeAdapter, 'getLive2DRuntimeAdapter').mockReturnValue(mockAdapter({ createTestControls: () => controls }));
    vi.spyOn(Live2DModelResources.prototype, 'loadCharacter').mockImplementation(async (_id, modelUrl, ready) => {
      const model = Object.assign(new Container(), { anchor: new ObservablePoint({ _onUpdate: () => {} }) });
      await ready({
        model, modelUrl, isCurrent: () => true, release: () => {},
        runtime: { runtimeFamily: 'cubism2', adapterId: 'pixi-live2d-display-cubism2', supported: true },
      });
    });
    vi.spyOn(stageManager, 'getApp').mockReturnValue({
      ticker: { add: vi.fn() }, renderer: {},
    } as unknown as ReturnType<typeof stageManager.getApp>);
    vi.spyOn(stageManager, 'getLayer').mockReturnValue(new Container());
    return controls;
  }

  async function loadReplacement(model: string) {
    const controls = mockCharacterPlayback();
    const source = { statementId: 'replace', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'replace',
      meta: { title: 'Replace' }, durationSeconds: 5,
      actions: [
        { id: 'first', source, time: 0, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
        { id: 'motion', source, time: 2, action: 'playMotion', params: { id: 'alice', motion: { kind: 'resource', key: 'wave' } } },
        { id: 'next', source, time: 2, action: 'addCharacter', params: { id: 'alice', model, enter: 'none' } },
        { id: 'face', source, time: 2, action: 'setExpression', params: { id: 'alice', expression: 'smile' } },
        { id: 'focus', source, time: 2, action: 'characterLookAt', params: { id: 'alice', point: [0.7, 0.1] } },
        { id: 'blink', source, time: 2, action: 'characterBlink', params: { id: 'alice', enabled: true, interval: 2 } },
      ],
    });
    return controls;
  }

  it.each(['first.json', 'second.json'])('keeps new performance and snapshots off the outgoing model when entering %s', async model => {
    const controls = await loadReplacement(model);
    const characters = live2DStageState(live2DManager).characters;
    const old = characters.get('alice')!;
    const pose = { params: new Float32Array([0.8]), opacities: new Float32Array([1]) };
    vi.spyOn(live2DManager, 'captureSnapshot').mockImplementation(id => characters.get(id) === old ? pose : null);
    const inserts = vi.spyOn(SnapshotStore.prototype, 'insert');
    vi.mocked(controls.applyFocus).mockClear();
    vi.mocked(controls.setBlink).mockClear();
    engine.getMasterTimeline()!.seek(2.008, false);
    expect.soft(inserts.mock.calls.some(([, models]) => models.get('alice') === pose)).toBe(false);
    expect.soft(old.expressionKey).not.toBe('smile');
    expect.soft(old._pendingPlayMotion).toBeUndefined();
    expect.soft(controls.applyFocus).not.toHaveBeenCalledWith(old.model, expect.objectContaining({ focusX: 0.7 }));
    expect.soft(controls.setBlink).not.toHaveBeenCalledWith(old.model, true, 2000, undefined, undefined, undefined);
    await vi.waitFor(() => {
      expect(characters.get('alice')).not.toBe(old);
      expect(characters.get('alice')?.expressionKey).toBe('smile');
    });
    const current = characters.get('alice')!;
    expect(current).not.toBe(old);
    expect(current._pendingPlayMotion).toMatchObject({ key: 'wave', sceneTime: 2.008 });
    expect(controls.applyFocus).toHaveBeenCalledWith(current.model, expect.objectContaining({ focusX: 0.7 }));
    expect(controls.setBlink).toHaveBeenCalledWith(current.model, true, 2000, 2.008, 2, 0);
  });

  it.each([2, 2 + 1e-9])('keeps the restored pose when playback starts at %s after seeking', async (seekTime) => {
    await loadReplacement('second.json');
    await engine.seek(seekTime);
    const characters = live2DStageState(live2DManager).characters;
    const restored = characters.get('alice')!;
    expect(restored.modelPath).toContain('second.json');
    const load = vi.mocked(Live2DModelResources.prototype.loadCharacter);
    load.mockClear();
    const motion = vi.spyOn(live2DManager, 'playMotion');
    const expression = vi.spyOn(live2DManager, 'setExpression');
    engine.getMasterTimeline()!.seek(seekTime + 0.016, false);
    await Promise.resolve();
    await Promise.resolve();
    expect(load).not.toHaveBeenCalled();
    expect(characters.get('alice')).toBe(restored);
    expect(motion).not.toHaveBeenCalled();
    expect(expression).not.toHaveBeenCalled();
  });

  it('excludes a replaced model when another character requests a snapshot earlier in the same tick', async () => {
    mockCharacterPlayback();
    const source = { statementId: 'pair', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'pair',
      meta: { title: 'Pair' }, durationSeconds: 5,
      actions: [
        { id: 'first', source, time: 0, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
        { id: 'bob', source, time: 0, action: 'addCharacter', params: { id: 'bob', model: 'bob.json', enter: 'none' } },
        { id: 'motion', source, time: 2, action: 'playMotion', params: { id: 'bob', motion: { kind: 'resource', key: 'wave' } } },
        { id: 'next', source, time: 2, action: 'addCharacter', params: { id: 'alice', model: 'next.json', enter: 'none' } },
      ],
    });
    const pose = { params: new Float32Array([0.8]), opacities: new Float32Array([1]) };
    vi.spyOn(live2DManager, 'captureSnapshot').mockReturnValue(pose);
    const inserts = vi.spyOn(SnapshotStore.prototype, 'insert');
    engine.getMasterTimeline()!.seek(2.008, false);
    expect(inserts).toHaveBeenCalledExactlyOnceWith(2.008, new Map([['bob', pose]]));
  });

  it('does not replay cues from a superseded entrance on the first tick at zero', async () => {
    mockCharacterPlayback();
    const source = { statementId: 'double', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'double',
      meta: { title: 'Double' }, durationSeconds: 3,
      actions: [
        { id: 'face', source, time: 0, action: 'setExpression', params: { id: 'alice', expression: 'old' } },
        { id: 'first', source, time: 0, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
        { id: 'next', source, time: 0, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
      ],
    });
    engine.getMasterTimeline()!.seek(0.016, false);
    const entry = live2DStageState(live2DManager).characters.get('alice')!;
    expect(entry.expressionKey).toBeFalsy();
  });

  it.each(['region', 'scene'])('resets a later expression and continues from zero after a %s loop', async kind => {
    mockCharacterPlayback();
    const source = { statementId: 'loop', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'loop',
      meta: { title: 'Loop' }, durationSeconds: 5,
      actions: [
        { id: 'enter', source, time: 0, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
        { id: 'face', source, time: 1, action: 'setExpression', params: { id: 'alice', expression: 'late' } },
      ],
    });
    const characters = live2DStageState(live2DManager).characters;
    const timeline = engine.getMasterTimeline()!;
    const end = kind === 'scene' ? timeline.duration() : 2;
    engine.setLoopRegion(0, end);
    engine.setLoopEnabled(true);
    engine.play();
    timeline.seek(1.5, false);
    expect(characters.get('alice')?.expressionKey).toBe('late');
    timeline.seek(end, false);
    expect(timeline.paused()).toBe(true);
    await vi.waitFor(() => {
      expect(engine.isPlaying()).toBe(true);
      expect(timeline.time()).toBeLessThan(1);
      expect(characters.get('alice')!.expressionKey).toBeFalsy();
    }, { timeout: 500 });
  });

  it('pauses cleanly when an asynchronous loop seek rejects', async () => {
    mockCharacterPlayback();
    const source = { statementId: 'loop-fail', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'loop-fail',
      meta: { title: 'Loop fail' }, durationSeconds: 2,
      actions: [
        { id: 'enter', source, time: 0, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
      ],
    });
    const timeline = engine.getMasterTimeline()!;
    const onPause = vi.fn();
    engine.onPause(onPause);
    vi.spyOn(engine, 'seek').mockRejectedValueOnce(new Error('asset missing'));
    engine.setLoopRegion(0, timeline.duration());
    engine.setLoopEnabled(true);
    engine.play();
    timeline.seek(timeline.duration(), false);
    await vi.waitFor(() => {
      expect(engine.isPlaying()).toBe(false);
      expect(onPause).toHaveBeenCalledTimes(1);
    });
  });

  it('lets a fade-out exit complete when a later entrance has an empty model path', async () => {
    mockCharacterPlayback();
    const source = { statementId: 'degraded-swap', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'degraded-swap',
      meta: { title: 'Degraded swap' }, durationSeconds: 5,
      actions: [
        { id: 'enter', source, time: 1, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
        { id: 'exit', source, time: 2, action: 'removeCharacter', params: { id: 'alice', exit: 'fadeOut', duration: 2 } },
        { id: 'broken', source, time: 3, action: 'addCharacter', params: { id: 'alice', model: '', enter: 'none' } },
      ],
    });
    const timeline = engine.getMasterTimeline()!;
    timeline.seek(2.5, false);
    await vi.waitFor(() => expect(live2DManager.hasCharacter('alice')).toBe(true));
    timeline.seek(4.1, false);
    expect(live2DManager.hasCharacter('alice')).toBe(false);
  });

  it('keeps the new model visible when a previous fade-out finishes after its entrance', async () => {
    mockCharacterPlayback();
    const source = { statementId: 'swap', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'overlap',
      meta: { title: 'Swap during fade' }, durationSeconds: 5,
      actions: [
        { id: 'enter', source, time: 1, action: 'addCharacter', params: { id: 'alice', model: 'first.json', enter: 'none' } },
        { id: 'exit', source, time: 2, action: 'removeCharacter', params: { id: 'alice', exit: 'fadeOut', duration: 2 } },
        { id: 'swap', source, time: 3, action: 'addCharacter', params: { id: 'alice', model: 'second.json', enter: 'none' } },
      ],
    });
    const timeline = engine.getMasterTimeline()!;
    timeline.seek(2.5, false);
    await vi.waitFor(() => expect(live2DManager.hasCharacter('alice')).toBe(true));
    expect(engine.transformationProxies.get('alice')?.opacity).toBeCloseTo(0.984375);
    timeline.seek(3.1, false);
    await vi.waitFor(() => expect(live2DManager.getCharacterInfo('alice')?.modelPath).toContain('second.json'));
    timeline.seek(3.5, false);
    expect.soft(engine.transformationProxies.get('alice')?.opacity).toBe(1);
    timeline.seek(4.1, false);
    expect(live2DManager.hasCharacter('alice')).toBe(true);
  });

  it.each([
    { time: 1, seekFirst: false },
    { time: 1, seekFirst: true },
    { time: 2, seekFirst: false },
    { time: 2.125, seekFirst: true },
  ])('plays only on-stage performance and keeps earlier rim lighting (cue $time, seek $seekFirst)', async ({ time, seekFirst }) => {
    const controls = mockCharacterPlayback();
    const source = { statementId: 'entrance', outputKey: 'primary' };
    await engine.loadPreparedScene({
      kind: 'prepared-compiled-scene', sourceSchemaVersion: 5, sceneId: 'late-entry',
      meta: { title: 'Late entry' }, durationSeconds: 5,
      actions: [
        { id: 'motion', source, time, action: 'playMotion', params: { id: 'alice', motion: { kind: 'resource', key: 'wave' } } },
        { id: 'gaze', source, time, action: 'characterLookAt', params: { id: 'alice', point: [0.5, 0.1], duration: 3 } },
        { id: 'blink', source, time, action: 'characterBlink', params: { id: 'alice', enabled: true, interval: 2 } },
        { id: 'face', source, time, action: 'setExpression', params: { id: 'alice', expression: 'smile' } },
        { id: 'rim', source, time: 1, action: 'setCharacterRimLight', params: { id: 'alice', mode: 'modulate', duration: 2 } },
        { id: 'enter', source, time: 2, action: 'addCharacter', params: { id: 'alice', model: 'figure/alice.json', enter: 'none' } },
      ],
    });
    const timeline = engine.getMasterTimeline()!;
    if (seekFirst) {
      await engine.seek(1.5);
    } else {
      const motion = vi.spyOn(live2DManager, 'playMotion');
      const expression = vi.spyOn(live2DManager, 'setExpression');
      const lookAt = vi.spyOn(live2DManager, 'lookAt');
      const blink = vi.spyOn(live2DManager, 'setBlink');
      timeline.seek(1.5, false);
      for (const dispatch of [motion, expression, lookAt, blink]) expect(dispatch).not.toHaveBeenCalled();
    }
    timeline.seek(2.25, false);
    await vi.waitFor(() => expect(live2DManager.hasCharacter('alice')).toBe(true));
    const entry = live2DStageState(live2DManager).characters.get('alice')!;
    const model = entry.model;
    if (time < 2) {
      expect(entry._pendingPlayMotion).toBeFalsy();
      expect(entry.expressionKey).toBeFalsy();
      expect(controls.applyFocus).not.toHaveBeenCalledWith(model, expect.objectContaining({ focusX: 0.5 }));
      expect(controls.setBlink).not.toHaveBeenCalledWith(model, true, 2000, 2.25, time, expect.anything());
    } else {
      const elapsed = 2.25 - time;
      expect(entry._pendingPlayMotion).toMatchObject({ key: 'wave', offset: elapsed, sceneTime: 2.25 });
      expect(entry.expressionKey).toBe('smile');
      expect(controls.applyFocus).toHaveBeenCalledWith(model, expect.objectContaining({
        focusX: 0.5, options: expect.objectContaining({ elapsed }),
      }));
      expect(controls.setBlink).toHaveBeenCalledWith(model, true, 2000, 2.25, time, expect.anything());
    }
    expect(entry.rimFilter?.alpha).toBe(1);
    timeline.seek(3.5, false);
    expect(entry.rimFilter?.alpha).toBe(0);
  });

  it('keeps the button paused when play has no loaded timeline', () => {
    adapter.play();

    expect(engine.isPlaying()).toBe(false);
    expect(store.playing).toBe(false);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('updates the button and stops time polling when playback completes', async () => {
    await loadScene();
    adapter.play();
    const onTime = vi.fn();
    adapter.subscribeTime(onTime);
    const timeline = engine.getMasterTimeline()!;
    timeline.seek(timeline.duration(), false);

    expect(engine.isPlaying()).toBe(false);
    expect(store.playing).toBe(false);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
    expect(onTime).toHaveBeenLastCalledWith(engine.getCurrentTime());
  });

  it('keeps playback running through a final resource motion and stops at its end', async () => {
    const document: CurrentSceneDocument = {
      schemaVersion: 5, sceneId: 'final-resource-motion',
      meta: { title: 'Final resource motion', characters: [{ id: 'alice', name: 'Alice' }] },
      statements: [{
        id: 'tail', type: 'characterPerformance', time: 6,
        params: { target: 'alice', motion: { kind: 'resource', key: 'wave', durationSeconds: 2.5 } },
      }],
    };
    const pipeline = new SemanticScenePipeline({ resolveAsset: (source) => source });
    const { prepared } = await pipeline.processDocument(document);
    await engine.loadPreparedScene(prepared);
    adapter.play();
    const timeline = engine.getMasterTimeline()!;

    timeline.seek(6, false);
    expect(store.playing).toBe(true);
    timeline.seek(8, false);
    expect(store.playing).toBe(true);
    expect(timeline.duration()).toBeCloseTo(8.5, 2);
    timeline.seek(timeline.duration(), false);
    expect(store.playing).toBe(false);
  });

  it('tracks play and pause called directly on the engine', async () => {
    await loadScene();
    engine.play();
    expect(store.playing).toBe(true);

    engine.pause();
    expect(store.playing).toBe(false);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
  });

  it.each([true, false])('pauses immediately and stays paused after a user seek (forceReconstruct=%s)', async (forceReconstruct) => {
    await loadScene();
    adapter.play();
    const states: boolean[] = [];
    store.subscribe(() => states.push(store.playing));
    const timeline = engine.getMasterTimeline()!;

    const seeking = adapter.seek(2, forceReconstruct);
    const immediatelyPlaying = engine.isPlaying();
    const immediatelyStorePlaying = store.playing;
    const immediatelyTimelinePaused = timeline.paused();
    await seeking;

    expect(immediatelyPlaying).toBe(false);
    expect(immediatelyStorePlaying).toBe(false);
    expect(immediatelyTimelinePaused).toBe(true);
    expect(states).toEqual([false]);
    expect(engine.isPlaying()).toBe(false);
    expect(store.playing).toBe(false);
    expect(timeline.paused()).toBe(true);
    expect(engine.getCurrentTime()).toBeCloseTo(2);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
  });

  it.each([true, false])('restores the playing state after an internal seek (forceReconstruct=%s)', async (forceReconstruct) => {
    await loadScene();
    adapter.play();
    const states: boolean[] = [];
    store.subscribe(() => states.push(store.playing));

    await engine.seek(2, forceReconstruct);

    expect(states).toEqual([false, true]);
    expect(engine.isPlaying()).toBe(true);
    expect(store.playing).toBe(true);
  });

  it('stays paused through queued scrubbing and the final reconstruction', async () => {
    await loadScene();
    adapter.play();
    const states: boolean[] = [];
    store.subscribe(() => states.push(store.playing));

    await Promise.all([
      adapter.seek(1, false),
      adapter.seek(2, false),
      adapter.seek(3, true),
    ]);

    expect(states).toEqual([false]);
    expect(engine.isPlaying()).toBe(false);
    expect(engine.getMasterTimeline()!.paused()).toBe(true);
    expect(engine.getCurrentTime()).toBeCloseTo(3);
  });

  it('honors an explicit play request during a user seek', async () => {
    await loadScene();
    adapter.play();

    const seeking = adapter.seek(2);
    adapter.play();
    await seeking;

    expect(engine.isPlaying()).toBe(true);
    expect(store.playing).toBe(true);
    expect(engine.getMasterTimeline()!.paused()).toBe(false);
  });

  it('tracks the stop and resume during a document edit', async () => {
    await loadScene();
    adapter.play();
    const states: boolean[] = [];
    store.subscribe(() => states.push(store.playing));

    await loadScene('Edited title');

    expect(states).toEqual([false, true]);
    expect(store.playing).toBe(engine.isPlaying());
  });

  it('updates the button if an edit fails after stopping playback', async () => {
    await loadScene();
    adapter.play();
    vi.spyOn(engine as any, 'prewarmModels').mockRejectedValue(new Error('projection failed'));

    await expect(loadScene('Failed edit')).rejects.toThrow('projection failed');

    expect(engine.isPlaying()).toBe(false);
    expect(store.playing).toBe(false);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
  });

  it.each([true, false])('updates the button when seek fails (forceReconstruct=%s)', async (forceReconstruct) => {
    await loadScene();
    adapter.play();
    vi.spyOn(engine as any, 'syncAllStates').mockRejectedValue(new Error('seek failed'));

    await expect(adapter.seek(2, forceReconstruct)).rejects.toThrow('seek failed');

    expect(engine.isPlaying()).toBe(false);
    expect(store.playing).toBe(false);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
  });

  it('updates the button when the runtime is destroyed', async () => {
    await loadScene();
    adapter.play();

    engine.destroy();

    expect(engine.isPlaying()).toBe(false);
    expect(store.playing).toBe(false);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
  });

  it('unsubscribes from engine state changes when the adapter is disposed', async () => {
    await loadScene();
    engine.play();
    expect(store.playing).toBe(true);
    adapter.dispose();
    const listener = vi.fn();
    store.subscribe(listener);
    vi.mocked(requestAnimationFrame).mockClear();

    engine.pause();
    engine.play();

    expect(listener).not.toHaveBeenCalled();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('initializes from an engine that is already playing', async () => {
    await loadScene();
    adapter.dispose();
    engine.play();
    expect(store.playing).toBe(false);

    adapter = new PlaybackAdapter(store, engine as any);

    expect(store.playing).toBe(true);
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
  });
});
