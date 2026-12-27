import { describe, expect, it } from 'vitest';
import { computeSceneStateAtTime } from '../engine/RuntimeSceneState';
import type { RuntimeTimelineScene } from '../engine/RuntimeTimelineScene';
import { evaluateCharacterEase } from '../engine/CharacterAnimationContract';

describe('RuntimeSceneState graphic layer reconstruction', () => {
  const scene = {
    sceneId: 'graphic-state',
    meta: { title: 'Graphic state', characters: [] },
    timeline: [
      {
        _id: 'image-add',
        action: 'addImage' as const,
        time: 0,
        params: {
          id: 'poster',
          file: 'images/poster.png',
          position: [0.2, 0.3],
          scale: 1,
          opacity: 1,
          z: 20,
        },
      },
      {
        _id: 'image-transform',
        action: 'transformImage' as const,
        time: 1,
        params: {
          id: 'poster',
          position: [0.8, 0.7],
          scale: 2,
          opacity: 0.5,
          duration: 2,
        },
      },
      {
        _id: 'image-remove',
        action: 'removeImage' as const,
        time: 4,
        params: { id: 'poster', duration: 1 },
      },
      {
        _id: 'text-add',
        action: 'addTextLayer' as const,
        time: 0,
        params: {
          id: 'title',
          text: 'Hello',
          position: [0.5, 0.5],
          style: 'fadeIn',
          duration: 1,
          opacity: 1,
        },
      },
      {
        _id: 'text-transform',
        action: 'transformTextLayer' as const,
        time: 1,
        params: {
          id: 'title',
          position: [0.7, 0.5],
          scale: 2,
          duration: 2,
        },
      },
      {
        _id: 'text-remove',
        action: 'removeTextLayer' as const,
        time: 4,
        params: { id: 'title', duration: 1 },
      },
    ],
  };

  it('rebuilds image and text transforms at a middle timestamp', () => {
    const state = computeSceneStateAtTime(scene, 2);
    const image = state.images.get('poster');
    const text = state.textLayers.get('title');

    expect(image).toEqual(expect.objectContaining({
      file: 'images/poster.png',
      position: [0.5, 0.5],
      scale: 1.5,
      opacity: 0.75,
      z: 20,
    }));
    expect(text).toEqual(expect.objectContaining({
      text: 'Hello',
      position: [0.6, 0.5],
      scale: 1.5,
      opacity: 1,
    }));
  });

  it('keeps fade removal visible during the interval and removes it after completion', () => {
    const duringRemoval = computeSceneStateAtTime(scene, 4.5);
    expect(duringRemoval.images.get('poster')?.opacity).toBeCloseTo(0.25);
    expect(duringRemoval.textLayers.get('title')?.opacity).toBeCloseTo(0.5);

    const afterRemoval = computeSceneStateAtTime(scene, 5);
    expect(afterRemoval.images.has('poster')).toBe(false);
    expect(afterRemoval.textLayers.has('title')).toBe(false);
  });

  it('keeps the latest dialogue visible after its reveal duration until another dialogue starts', () => {
    const dialogueScene = {
      sceneId: 'dialogue-state',
      meta: { title: 'Dialogue state', characters: [] },
      timeline: [
        {
          _id: 'line-1',
          action: 'dialogue' as const,
          time: 1,
          params: { speaker: 'Tomori', text: 'First line', duration: 2 },
        },
        {
          _id: 'camera-hold',
          action: 'cameraMove' as const,
          time: 4,
          params: { duration: 1 },
        },
        {
          _id: 'line-2',
          action: 'dialogue' as const,
          time: 6,
          params: { speaker: 'Tomori', text: 'Second line', duration: 2 },
        },
      ],
    } as any;

    expect(computeSceneStateAtTime(dialogueScene, 0.5).dialogue).toBeNull();
    expect(computeSceneStateAtTime(dialogueScene, 3.5).dialogue)
      .toEqual(expect.objectContaining({ _id: 'line-1', text: 'First line', startTime: 1, duration: 2 }));
    expect(computeSceneStateAtTime(dialogueScene, 6).dialogue)
      .toEqual(expect.objectContaining({ _id: 'line-2', text: 'Second line', startTime: 6, duration: 2 }));
  });

  it('materializes character entrance, transform, and exit with the GSAP ease curve', () => {
    const characterScene = {
      sceneId: 'character-state',
      meta: { title: 'Character state', characters: [] },
      timeline: [
        {
          action: 'addCharacter' as const,
          time: 0,
          params: {
            id: 'tomori',
            model: 'figure/tomori/model.json',
            position: [0.2, 0.4],
            scale: 1,
            enter: 'fadeIn',
            duration: 1,
            enterEase: 'power3.in',
          },
        },
        {
          action: 'transformCharacter' as const,
          time: 1,
          params: {
            id: 'tomori',
            position: [0.8, 0.8],
            scale: 2,
            opacity: 0.8,
            duration: 1,
            ease: 'power2.in',
          },
        },
        {
          action: 'removeCharacter' as const,
          time: 2,
          params: {
            id: 'tomori',
            exit: 'fadeOut',
            duration: 1,
            exitEase: 'power2.in',
          },
        },
      ],
    } as any;

    const entranceMid = computeSceneStateAtTime(characterScene, 0.5).characters.get('tomori')!;
    expect(entranceMid.opacity).toBeCloseTo(0.0625, 6);
    expect(entranceMid.opacity).not.toBeCloseTo(0.5, 3);

    const transformMid = computeSceneStateAtTime(characterScene, 1.5).characters.get('tomori')!;
    expect(transformMid.position).toEqual([0.275, 0.45]);
    expect(transformMid.scale).toBeCloseTo(1.125, 6);
    expect(transformMid.opacity).toBeCloseTo(0.975, 6);

    const exitMid = computeSceneStateAtTime(characterScene, 2.5).characters.get('tomori')!;
    expect(exitMid.opacity).toBeCloseTo(0.7, 6);
    expect(computeSceneStateAtTime(characterScene, 3).characters.has('tomori')).toBe(false);
  });

  it('materializes the latest blink state at the target time', () => {
    const characterScene = {
      sceneId: 'character-blink-state',
      meta: { title: 'Character blink state', characters: [] },
      timeline: [
        {
          action: 'addCharacter' as const,
          time: 0,
          params: { id: 'tomori', model: 'figure/tomori/model.json', enter: 'none' },
        },
        {
          action: 'characterBlink' as const,
          time: 1,
          params: { id: 'tomori', enabled: false, interval: 2.5 },
        },
        {
          action: 'characterBlink' as const,
          time: 2,
          params: { id: 'tomori', enabled: true, interval: 1.5 },
        },
      ],
    } as any;

    expect(computeSceneStateAtTime(characterScene, 0.5).characters.get('tomori')!.blink)
      .toBeNull();
    expect(computeSceneStateAtTime(characterScene, 1.5).characters.get('tomori')!.blink)
      .toEqual({ enabled: false, intervalMs: 2500, startTime: 1 });
    expect(computeSceneStateAtTime(characterScene, 2.5).characters.get('tomori')!.blink)
      .toEqual({ enabled: true, intervalMs: 1500, startTime: 2 });
  });

  it('materializes the look-at transition at the target time instead of jumping to final', () => {
    const characterScene = {
      sceneId: 'character-look-at-state',
      meta: { title: 'Character look-at state', characters: [] },
      timeline: [
        {
          action: 'addCharacter' as const,
          time: 0,
          params: { id: 'tomori', model: 'figure/tomori/model.json', enter: 'none' },
        },
        {
          action: 'characterLookAt' as const,
          time: 1,
          params: {
            id: 'tomori',
            point: [1, 0],
            enabled: true,
            duration: 1,
          },
        },
      ],
    } as any;

    const before = computeSceneStateAtTime(characterScene, 0.5).characters.get('tomori')!;
    expect(before.lookAt).toBeNull();

    const atStart = computeSceneStateAtTime(characterScene, 1).characters.get('tomori')!.lookAt!;
    expect(atStart.startTime).toBe(1);
    expect(atStart.duration).toBe(1);
    expect(atStart.fromFocus).toEqual([0, 0]);
    expect(atStart.toFocus).toEqual([1, 0]);
    expect(atStart.focus[0]).toBeCloseTo(0, 6);

    const mid = computeSceneStateAtTime(characterScene, 1.5).characters.get('tomori')!.lookAt!;
    expect(mid.startTime).toBe(1);
    expect(mid.duration).toBe(1);
    expect(mid.toFocus).toEqual([1, 0]);
    const easedMid = evaluateCharacterEase('power1.out', 0.5);
    expect(mid.focus[0]).toBeCloseTo(easedMid, 6);
    expect(mid.focus[1]).toBeCloseTo(0, 6);

    const after = computeSceneStateAtTime(characterScene, 2.5).characters.get('tomori')!.lookAt!;
    expect(after.focus[0]).toBeCloseTo(1, 6);
  });

  it('resolves target-follow lookAt against the target position at the requested time', () => {
    const followScene = {
      sceneId: 'character-look-at-follow',
      meta: { title: 'Character look-at follow', characters: [] },
      timeline: [
        {
          action: 'addCharacter' as const,
          time: 0,
          params: { id: 'self', model: 'figure/self/model.json', enter: 'none', position: [0.5, 0.5] },
        },
        {
          action: 'addCharacter' as const,
          time: 0,
          params: { id: 'target', model: 'figure/target/model.json', enter: 'none', position: [0.2, 0.5] },
        },
        {
          action: 'characterLookAt' as const,
          time: 0,
          params: { id: 'self', target: 'target', point: [0, 0], enabled: true },
        },
        {
          action: 'transformCharacter' as const,
          time: 1,
          params: {
            id: 'target',
            position: [0.8, 0.5],
            duration: 2,
            ease: 'none',
          },
        },
      ],
    } as any;

    const initial = computeSceneStateAtTime(followScene, 1).characters.get('self')!.lookAt!;
    expect(initial.focus[0]).toBeCloseTo(-0.6, 6);

    // Target is exactly level with self at t=2 → neutral gaze, not initial/final.
    const mid = computeSceneStateAtTime(followScene, 2).characters.get('self')!.lookAt!;
    expect(mid.focus[0]).toBeCloseTo(0, 6);

    const final = computeSceneStateAtTime(followScene, 3).characters.get('self')!.lookAt!;
    expect(final.focus[0]).toBeCloseTo(0.6, 6);
  });

  it('applies same-timestamp character actions authored before addCharacter while preserving author order', () => {
    const scene: RuntimeTimelineScene = {
      sceneId: 'same-time-character-order',
      meta: { title: 'Same-time character order', characters: [] },
      timeline: [
        {
          _id: 'act-1',
          action: 'playMotion',
          time: 1,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/thinking01' } },
        },
        {
          _id: 'act-2',
          action: 'setExpression',
          time: 1,
          params: { id: 'anon', expression: 'happy' },
        },
        {
          _id: 'act-3',
          action: 'characterBlink',
          time: 1,
          params: { id: 'anon', enabled: false },
        },
        {
          _id: 'act-4',
          action: 'characterLookAt',
          time: 1,
          params: { id: 'anon', point: [0.5, -0.25], enabled: true, duration: 0 },
        },
        {
          _id: 'act-5',
          action: 'addCharacter',
          time: 1,
          params: { id: 'anon', model: 'figure/anon/model.json', enter: 'none', position: [0.5, 1] },
        },
        {
          _id: 'act-6',
          action: 'playMotion',
          time: 4.9,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/gacha_e235_01' } },
        },
      ],
    };

    const at237 = computeSceneStateAtTime(scene, 2.37).characters.get('anon')!;
    expect(at237.motion?.output).toEqual({ kind: 'resource', key: 'anon/thinking01' });
    expect(at237.expression?.key).toBe('happy');
    expect(at237.blink?.enabled).toBe(false);
    expect(at237.lookAt?.focus).toEqual([0.5, -0.25]);

    // When two motions share the entrance timestamp (one before, one after addCharacter),
    // the later authored motion still wins.
    const overrideScene: RuntimeTimelineScene = {
      ...scene,
      timeline: [
        ...scene.timeline.slice(0, 5),
        {
          _id: 'act-override',
          action: 'playMotion',
          time: 1,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/override' } },
        },
      ],
    };
    expect(computeSceneStateAtTime(overrideScene, 2).characters.get('anon')?.motion?.output)
      .toEqual({ kind: 'resource', key: 'anon/override' });
  });

  it('does not leak a same-timestamp pre-add motion past a second addCharacter at the same timestamp', () => {
    const duplicateAddScene: RuntimeTimelineScene = {
      sceneId: 'same-time-duplicate-add',
      meta: { title: 'Same-time duplicate add', characters: [] },
      timeline: [
        {
          _id: 'act-1',
          action: 'playMotion',
          time: 1,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/first' } },
        },
        {
          _id: 'act-2',
          action: 'addCharacter',
          time: 1,
          params: { id: 'anon', model: 'figure/anon/casual.json', enter: 'none' },
        },
        {
          _id: 'act-3',
          action: 'addCharacter',
          time: 1,
          params: { id: 'anon', model: 'figure/anon/stage.json', enter: 'none' },
        },
      ],
    };

    const entered = computeSceneStateAtTime(duplicateAddScene, 2).characters.get('anon')!;
    expect(entered.model).toBe('figure/anon/stage.json');
    expect(entered.motion).toBeNull();
  });

  it('keeps same-timestamp removeCharacter ahead of addCharacter during a model swap', () => {
    const swapScene: RuntimeTimelineScene = {
      sceneId: 'same-time-model-swap',
      meta: { title: 'Same-time model swap', characters: [] },
      timeline: [
        {
          _id: 'act-1',
          action: 'addCharacter',
          time: 0,
          params: { id: 'anon', model: 'figure/anon/casual.json', enter: 'none' },
        },
        {
          _id: 'act-2',
          action: 'removeCharacter',
          time: 5,
          params: { id: 'anon', exit: 'none' },
        },
        {
          _id: 'act-3',
          action: 'playMotion',
          time: 5,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/wave' } },
        },
        {
          _id: 'act-4',
          action: 'addCharacter',
          time: 5,
          params: { id: 'anon', model: 'figure/anon/stage.json', enter: 'none' },
        },
      ],
    };

    const swapped = computeSceneStateAtTime(swapScene, 6).characters.get('anon')!;
    expect(swapped.model).toBe('figure/anon/stage.json');
    expect(swapped.motion?.output).toEqual({ kind: 'resource', key: 'anon/wave' });
  });

  it('keeps outgoing same-timestamp cues ahead of removeCharacter so they do not leak into a replacement', () => {
    const swapScene: RuntimeTimelineScene = {
      sceneId: 'same-time-outgoing-cue',
      meta: { title: 'Same-time outgoing cue', characters: [] },
      timeline: [
        {
          _id: 'act-1',
          action: 'addCharacter',
          time: 0,
          params: { id: 'anon', model: 'figure/anon/casual.json', enter: 'none' },
        },
        {
          _id: 'act-2',
          action: 'playMotion',
          time: 5,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/outgoing' } },
        },
        {
          _id: 'act-3',
          action: 'setCharacterRimLight',
          time: 5,
          params: { id: 'anon', color: '#ff0000', intensity: 1, duration: 0 },
        },
        {
          _id: 'act-4',
          action: 'removeCharacter',
          time: 5,
          params: { id: 'anon', exit: 'none' },
        },
        {
          _id: 'act-5',
          action: 'addCharacter',
          time: 5,
          params: { id: 'anon', model: 'figure/anon/stage.json', enter: 'none' },
        },
      ],
    };

    const afterSwap = computeSceneStateAtTime(swapScene, 6);
    expect(afterSwap.characters.get('anon')?.model).toBe('figure/anon/stage.json');
    expect(afterSwap.characters.get('anon')?.motion).toBeNull();
    expect(afterSwap.rimLights.has('anon')).toBe(false);
  });

  it('ignores off-stage performance before each entrance but retains early rim light', () => {
    const preEntranceScene: RuntimeTimelineScene = {
      sceneId: 'pre-entrance-character-state',
      meta: { title: 'Pre-entrance character state', characters: [] },
      timeline: [
        {
          _id: 'act-1',
          action: 'playMotion',
          time: 0,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/thinking01' } },
        },
        {
          _id: 'act-2',
          action: 'setExpression',
          time: 0.2,
          params: { id: 'anon', expression: 'happy' },
        },
        {
          _id: 'act-3',
          action: 'characterBlink',
          time: 0.3,
          params: { id: 'anon', enabled: false, interval: 2 },
        },
        {
          _id: 'act-4',
          action: 'characterLookAt',
          time: 0.4,
          params: { id: 'anon', point: [0.5, -0.25], enabled: true, duration: 0 },
        },
        {
          _id: 'act-5',
          action: 'setCharacterRimLight',
          time: 0.5,
          params: { id: 'anon', color: '#ffaa00', intensity: 0.8, duration: 0 },
        },
        {
          _id: 'act-6',
          action: 'addCharacter',
          time: 1,
          params: { id: 'anon', model: 'figure/anon/model.json', enter: 'none', position: [0.5, 1] },
        },
        {
          _id: 'act-7',
          action: 'removeCharacter',
          time: 2,
          params: { id: 'anon', exit: 'fadeOut', duration: 0.5 },
        },
        { _id: 'gap-blink', action: 'characterBlink', time: 2.5, params: { id: 'anon', enabled: false } },
        { _id: 'gap-look', action: 'characterLookAt', time: 2.5, params: { id: 'anon', point: [1, 0] } },
        {
          _id: 'act-8',
          action: 'playMotion',
          time: 2.6,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/reentry' } },
        },
        {
          _id: 'act-9',
          action: 'setExpression',
          time: 2.7,
          params: { id: 'anon', expression: 'surprised' },
        },
        {
          _id: 'act-10',
          action: 'addCharacter',
          time: 3,
          params: { id: 'anon', model: 'figure/anon/model.json', enter: 'none', position: [0.5, 1] },
        },
      ],
    };

    const beforeEntrance = computeSceneStateAtTime(preEntranceScene, 0.75);
    expect(beforeEntrance.characters.has('anon')).toBe(false);
    expect(beforeEntrance.rimLights.get('anon')).toMatchObject({ color: '#ffaa00', alpha: 0.8 });

    const firstLifetime = computeSceneStateAtTime(preEntranceScene, 1.5);
    const anon1 = firstLifetime.characters.get('anon')!;
    expect(anon1).toMatchObject({ motion: null, expression: null, blink: null, lookAt: null });
    expect(firstLifetime.rimLights.get('anon')).toMatchObject({ color: '#ffaa00', alpha: 0.8 });

    const secondLifetime = computeSceneStateAtTime(preEntranceScene, 3.5);
    const anon2 = secondLifetime.characters.get('anon')!;
    expect(anon2).toMatchObject({ motion: null, expression: null, blink: null, lookAt: null });
    expect(secondLifetime.rimLights.has('anon')).toBe(false);
  });

  it('drops an early rim light when an off-stage removal cancels it', () => {
    const cancelledPreEntrance: RuntimeTimelineScene = {
      sceneId: 'cancelled-pre-entrance',
      meta: { title: 'Cancelled pre-entrance', characters: [] },
      timeline: [
        {
          _id: 'act-1',
          action: 'playMotion',
          time: 0,
          params: { id: 'anon', motion: { kind: 'resource', key: 'anon/cancelled' } },
        },
        {
          _id: 'act-2',
          action: 'setCharacterRimLight',
          time: 0,
          params: { id: 'anon', color: '#ff0000', intensity: 1, duration: 0 },
        },
        {
          _id: 'act-3',
          action: 'removeCharacter',
          time: 0.5,
          params: { id: 'anon', exit: 'none' },
        },
        {
          _id: 'act-4',
          action: 'addCharacter',
          time: 1,
          params: { id: 'anon', model: 'figure/anon/model.json', enter: 'none' },
        },
      ],
    };

    const entered = computeSceneStateAtTime(cancelledPreEntrance, 1.5);
    expect(entered.characters.get('anon')?.motion).toBeNull();
    expect(entered.rimLights.has('anon')).toBe(false);
  });
});
