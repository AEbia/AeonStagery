import { describe, expect, it } from 'vitest';
import type { CharacterEntry } from '../engine/Live2DConfig';
import Live2DManager from '../engine/Live2DManager';
import { CubismPixiLive2DAdapter } from '../engine/Live2DRuntimeAdapter';
import { CharacterSynchronizer } from '../engine/coordinators/CharacterSynchronizer';
import { ProxyRegistry } from '../engine/coordinators/ProxyRegistry';
import { SnapshotStore } from '../engine/SnapshotStore';
import { parseCubism3MotionJson } from '../engine/live2d/cubism3MotionParser';
import { motionCurveCache } from '../engine/live2d/motionCurveCache';
import { createCubismModelFixture } from './helpers/cubismModelFixture';
import { live2DStageState } from './helpers/live2DStageState';

describe('converted Cubism 3+ custom motion playback', () => {
  function createActor() {
    const { model, drawn } = createCubismModelFixture(['ParamAngleX', 'ParamArmL']);
    const runtime = {
      runtimeFamily: 'cubism3-plus' as const,
      adapterId: 'untitled-pixi-live2d-engine-cubism' as const,
      supported: true,
    };
    const handle = new CubismPixiLive2DAdapter().createModelHandle('actor', model, runtime);
    const entry: CharacterEntry = {
      id: 'actor', model, modelPath: '', modelUrl: '', runtime,
      adapterId: runtime.adapterId, runtimeHandle: handle,
      config: {}, injectedParams: {}, lipSyncParameterIds: new Set(),
      baseHeight: 1000, motionEpoch: 0,
      idleSnapshot: { params: new Float32Array(2), opacities: new Float32Array([1]) },
    };
    const manager = new Live2DManager();
    live2DStageState(manager).characters.set('actor', entry);
    return { manager, entry, handle, drawn };
  }

  it.each([true, false])('applies converted body curves on seek and playback (scrubbing: %s)', async (isScrubbing) => {
    const { manager, entry, handle, drawn } = createActor();
    const { motion } = parseCubism3MotionJson({
      Version: 3,
      Meta: { Duration: 2, FadeInTime: 0 },
      Curves: [
        { Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 2, 30] },
        { Target: 'Parameter', Id: 'ParamArmL', Segments: [0, 0.2, 0, 2, 1] },
      ],
    });
    try {
      manager.setAutoUpdate(false);
      const synchronizer = new CharacterSynchronizer(manager);
      await synchronizer.syncTo({
        time: 1,
        desiredChars: new Map([['actor', {
          id: 'actor', model: 'actor.model3.json', config: {},
          motion: { output: motion, time: 0 },
        }]]),
        transformationProxies: new ProxyRegistry(), snapshotStore: new SnapshotStore(),
        shouldCancel: () => false, skipHardReset: true, isScrubbing,
      });
      expect(drawn()[0]).toBeCloseTo(15);
      expect(drawn()[1]).toBeCloseTo(0.6);

      manager.setAutoUpdate(true);
      await manager.updateAll(16, false, 1500);
      expect(drawn()[0]).toBeCloseTo(22.5);
      expect(drawn()[1]).toBeCloseTo(0.8);
    } finally {
      manager.releaseCustomMotion(entry);
      handle.dispose({ mode: 'destroy' });
    }
  });

  it.each(['playback', 'cold seek', 'snapshot seek'])('applies gaze once when a head turn fades in during %s', async (mode) => {
    const { manager, entry, handle, drawn } = createActor();
    const focus = [0.25, 0] as const;
    const { motion } = parseCubism3MotionJson({
      Meta: { Duration: 1, FadeInTime: 0.5 },
      Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, -10, 0, 1, -10] }],
    });
    try {
      manager.lookAt('actor', ...focus, 0);
      await manager.updateAll(0, true, 1000);
      expect(drawn()[0]).toBeCloseTo(7.5);

      if (mode === 'playback') {
        manager.playCustomMotion('actor', motion, 1);
        expect(drawn()[0]).toBeCloseTo(7.5);
        await manager.updateAll(0, true, 1000);
      } else {
        const snapshotStore = new SnapshotStore();
        if (mode === 'snapshot seek') snapshotStore.insert(1, new Map([['actor', manager.captureSnapshot('actor')!]]));
        manager.purgeAllCharacterRuntimeState();
        const actor = { id: 'actor', model: entry.modelPath, config: {}, lookAt: { point: focus, focus } };
        await new CharacterSynchronizer(manager).syncTo({
          time: 1, transformationProxies: new ProxyRegistry(), snapshotStore,
          desiredChars: new Map([['actor', { ...actor, motion: { output: motion, time: 1 } }]]),
          resolveStateAtTime: () => new Map([['actor', actor]]),
          shouldCancel: () => false, skipHardReset: true, isScrubbing: true,
        });
      }
      expect(drawn()[0]).toBeCloseTo(7.5);
      await manager.updateAll(0, true, 1500);
      expect(drawn()[0]).toBeCloseTo(-2.5);
    } finally {
      manager.releaseCustomMotion(entry);
      handle.dispose({ mode: 'destroy' });
    }
  });

  it('keeps the previous arm pose on playback and seek into a cached Motion3 without a file fade', async () => {
    const { manager, entry, handle, drawn } = createActor();
    const key = { adapterId: entry.runtime.adapterId, modelRuntimePath: entry.modelPath, motionKey: 'lower' };
    const armMotion = (start: number, end: number) => parseCubism3MotionJson({
      Meta: { Duration: 1 },
      Curves: [{ Target: 'Parameter', Id: 'ParamArmL', Segments: [0, start, 0, 1, end] }],
    }).motion;
    const previous = armMotion(1, 1);
    try {
      await motionCurveCache.ensure({
        ...key, fps: 60, sample: async () => ({ status: 'sampled', motion: armMotion(0, 0.5) }),
      });
      manager.playCustomMotion('actor', previous, 0);
      await manager.updateAll(0, true, 1000);
      expect(drawn()[1]).toBeCloseTo(1);
      manager.playMotion('actor', key.motionKey, 3, 0, 1);
      await manager.updateAll(0, true, 1000);
      expect(drawn()[1]).toBeCloseTo(1);
      await manager.updateAll(0, true, 1500);
      expect(drawn()[1]).toBeCloseTo(0.25);

      manager.purgeAllCharacterRuntimeState();
      const actor = { id: 'actor', model: entry.modelPath, config: {} };
      await new CharacterSynchronizer(manager).syncTo({
        time: 1, transformationProxies: new ProxyRegistry(), snapshotStore: new SnapshotStore(),
        desiredChars: new Map([['actor', { ...actor, motion: { output: { kind: 'resource', key: key.motionKey }, time: 1 } }]]),
        resolveStateAtTime: () => new Map([['actor', { ...actor, motion: { output: previous, time: 0 } }]]),
        shouldCancel: () => false, skipHardReset: true, isScrubbing: true,
      });
      expect(drawn()[1]).toBeCloseTo(1);
    } finally {
      motionCurveCache.invalidate(key);
      manager.releaseCustomMotion(entry);
      handle.dispose({ mode: 'destroy' });
    }
  });
});
