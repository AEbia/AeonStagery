import type { RuntimeTimelineAction, RuntimeTimelineScene } from '../RuntimeTimelineScene';
import type { PreparedCompiledScene } from '../../api/types/semantic-scene';
import { isPreparedAssetRef } from '../PreparedRuntimeScene';
import { describeLive2DModelEntrypoint } from '../../services/collaboration/assets/Live2DModelEntry';

export interface SceneReloadIdentitySnapshot {
  scene: RuntimeTimelineScene | null;
  actionSignatures: Map<RuntimeTimelineAction['_id'], string> | null;
  auxSignature: string | null;
  durationOverride: number | undefined;
}

export interface SceneReloadDiffResult {
  isSameScene: boolean;
  unchanged: boolean;
  invalidationTime: number;
  actionSignatures: Map<RuntimeTimelineAction['_id'], string>;
  auxSignature: string;
}

/**
 * Signature of the non-action scene header fields. Compared during the reload
 * diff so a change in meta/audio/visual still triggers a rebuild even when no
 * action content changed.
 */
export function sceneAuxSignature(scene: RuntimeTimelineScene): string {
  return JSON.stringify({ meta: scene.meta, audio: scene.audio, visual: scene.visual });
}

/**
 * Single-pass reload diff: one JSON round trip per incoming action builds the
 * signature map that serves BOTH the content-identity skip check and the
 * earliest edit point (snapshot invalidation).
 *
 * Keys are `_id`, which the prepared-scene converter always populates and
 * is assumed unique per timeline (see RuntimeTimelineAction).
 */
export function diffSceneReload(
  previous: SceneReloadIdentitySnapshot,
  nextScene: RuntimeTimelineScene,
  nextDurationOverride: number | undefined,
): SceneReloadDiffResult {
  const previousScene = previous.scene;
  const isSameScene = previousScene?.sceneId === nextScene.sceneId;

  const actionSignatures = new Map<RuntimeTimelineAction['_id'], string>();
  for (const action of nextScene.timeline) {
    actionSignatures.set(action._id, JSON.stringify(action));
  }

  let changedActionCount = 0;
  let invalidationTime = 0;
  if (previousScene && isSameScene) {
    invalidationTime = Number.MAX_VALUE;
    const oldMap = new Map(previousScene.timeline.map((action) => [action._id, action]));
    const previousSignatures = previous.actionSignatures;
    for (const action of nextScene.timeline) {
      const old = oldMap.get(action._id);
      if (!old || previousSignatures?.get(action._id) !== actionSignatures.get(action._id)) {
        changedActionCount++;
        invalidationTime = Math.min(
          invalidationTime,
          action.time || 0,
          old ? (old.time || 0) : Number.MAX_VALUE,
        );
      }
    }
    for (const old of previousScene.timeline) {
      if (!actionSignatures.has(old._id)) {
        changedActionCount++;
        invalidationTime = Math.min(invalidationTime, old.time || 0);
      }
    }
    if (invalidationTime === Number.MAX_VALUE) invalidationTime = 0;
    // Deduct a tiny margin to ensure we don't keep a snapshot taken at the
    // exact millisecond of the edit.
    invalidationTime = Math.max(0, invalidationTime - 0.001);
  }

  const auxSignature = sceneAuxSignature(nextScene);
  const unchanged = isSameScene
    && previousScene !== null
    && previous.durationOverride === nextDurationOverride
    && previous.auxSignature === auxSignature
    && changedActionCount === 0
    && previousScene.timeline.length === nextScene.timeline.length;

  return {
    isSameScene,
    unchanged,
    invalidationTime,
    actionSignatures,
    auxSignature,
  };
}

/**
 * Returns true when the scene has at least one character and every character
 * uses an available Cubism 3+ model (which supports on-demand direct seek
 * without background PreBakeDaemon snapshots).
 */
export function hasOnlyDirectSeekModels(scene: PreparedCompiledScene): boolean {
  let found = false;
  for (const action of scene.actions) {
    if (action.action !== 'addCharacter') continue;
    const model = action.params.model;
    if (
      !isPreparedAssetRef(model)
      || model.unavailable
      || describeLive2DModelEntrypoint(model.source).runtimeFamily !== 'cubism3-plus'
    ) {
      return false;
    }
    found = true;
  }
  return found;
}
