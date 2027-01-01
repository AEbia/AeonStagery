import type { RuntimeTimelineAction, RuntimeTimelineScene } from '../RuntimeTimelineScene';
import { resolveVisualStateAtTime } from '../../services/visual-authoring/VisualStateResolver';
import { resolveVisualLightingOverlay } from '../visual-runtime/VisualRuntimeResolver';
import { sceneRequiresVisualSync } from '../visual-runtime/visualSyncPolicy';
import type { VisualLightingOverlay } from '../visual-runtime/VisualRuntimeResolver';
import type { LightingSnapshot } from '../LightingSnapshot';

export interface LightingSystemMuscle {
  deriveLightingSnapshotAtTime(
    time: number,
    timeline: readonly RuntimeTimelineAction[],
    overlay: VisualLightingOverlay | null,
  ): LightingSnapshot;
  applySnapshot(snapshot: LightingSnapshot): void;
}

export interface ObjectCompositeMuscle {
  clearAll(scene: RuntimeTimelineScene | null): void;
  apply(
    scene: RuntimeTimelineScene,
    visualState: ReturnType<typeof resolveVisualStateAtTime>,
    time: number,
  ): void;
}

/**
 * Coordinates timeline lighting snapshots and visual-composition overlays
 * between LightingSystem and ObjectCompositeRuntimeController.
 */
export class VisualLightingCoordinator {
  private lastVisualOverlayKey: string | null = null;
  private readonly lighting: LightingSystemMuscle;
  private readonly composite: ObjectCompositeMuscle;

  constructor(lighting: LightingSystemMuscle, composite: ObjectCompositeMuscle) {
    this.lighting = lighting;
    this.composite = composite;
  }

  reset(): void {
    this.lastVisualOverlayKey = null;
  }

  resolveVisualLightingOverlayAtTime(
    scene: RuntimeTimelineScene | null,
    time: number,
  ): VisualLightingOverlay | null {
    if (!sceneRequiresVisualSync(scene) || !scene) {
      return null;
    }
    const visualState = resolveVisualStateAtTime(scene, time);
    return resolveVisualLightingOverlay(visualState, scene);
  }

  syncLighting(scene: RuntimeTimelineScene | null, time: number): void {
    if (!scene) {
      this.lighting.applySnapshot(this.lighting.deriveLightingSnapshotAtTime(time, [], null));
      return;
    }
    const overlay = this.resolveVisualLightingOverlayAtTime(scene, time);
    const snapshot = this.lighting.deriveLightingSnapshotAtTime(time, scene.timeline, overlay);
    this.lighting.applySnapshot(snapshot);
  }

  syncVisual(scene: RuntimeTimelineScene | null, time: number): void {
    if (!sceneRequiresVisualSync(scene)) {
      if (this.lastVisualOverlayKey !== null) {
        this.lastVisualOverlayKey = null;
      }
      this.composite.clearAll(scene ?? null);
      return;
    }

    if (!scene) return;
    const visualState = resolveVisualStateAtTime(scene, time);
    const overlay = resolveVisualLightingOverlay(visualState, scene);
    const nextKey = overlay ? JSON.stringify(overlay) : null;
    if (nextKey !== this.lastVisualOverlayKey) {
      this.lastVisualOverlayKey = nextKey;
    }
    this.composite.apply(scene, visualState, time);
  }
}
