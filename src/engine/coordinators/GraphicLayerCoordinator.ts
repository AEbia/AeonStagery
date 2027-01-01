import type { CameraState } from '../../api/types/camera';
import type { LayerName } from '../../api/types/common';
import type { RuntimeTimelineScene } from '../RuntimeTimelineScene';
import type { RuntimeImageLayerState, RuntimeTextLayerState } from '../RuntimeSceneState';

export interface GraphicStageMuscle {
  invalidateImageReconciliation?: () => void;
  beginImageReconciliation?: (activeIds: ReadonlySet<string>) => number;
  getImageLoadError?: (id: string) => string | null;
  reportImageError?: (id: string | undefined, file: string, error: unknown) => string;
  materializeImage?: (config: {
    id: string;
    file: string;
    position?: [number, number] | { x: number; y: number };
    scale?: number;
    rotation?: number;
    opacity?: number;
    zIndex?: number;
    z?: number;
  }, epoch?: number) => Promise<unknown>;
  updateImages?: (camera: { position: CameraState['position']; zoom: number }) => void;
}

export interface GraphicTextLayerMuscle {
  reconcileLayers(textLayers: Map<string, RuntimeTextLayerState>): void;
}

export interface CustomAnimHostMuscle {
  clear?: () => void;
  reconcileAtTime?: (entries: ReadonlyArray<{
    key: string;
    file: string;
    duration: number;
    layer: LayerName;
    elapsed: number;
    startTime: number;
  }>) => Promise<void>;
}

export interface GraphicLayerEventBus {
  emit(event: 'toast:show', payload: { id: string; message: string; type: 'error' }): unknown;
}

export interface GraphicLayerLogger {
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface GraphicLayerSyncInput {
  scene: RuntimeTimelineScene | null;
  time: number;
  /** Returns false once a scene switch or newer seek has superseded this pass. */
  isCurrent?: () => boolean;
  computeLayers: () => {
    images: Map<string, RuntimeImageLayerState>;
    textLayers: Map<string, RuntimeTextLayerState>;
  };
  getCamera: () => Pick<CameraState, 'position' | 'zoom'>;
  resolvePathAsync: (path: string) => Promise<string>;
}

/**
 * Reconciles text layers, custom HTML/canvas animations, and staged async image
 * layers for seek/export reconstruction with epoch-based cancellation safety.
 */
export class GraphicLayerCoordinator {
  private readonly stage: GraphicStageMuscle;
  private readonly textLayers: GraphicTextLayerMuscle;
  private readonly customAnimHost: CustomAnimHostMuscle;
  private readonly eventBus: GraphicLayerEventBus;
  private readonly logger: GraphicLayerLogger;

  constructor(
    stage: GraphicStageMuscle,
    textLayers: GraphicTextLayerMuscle,
    customAnimHost: CustomAnimHostMuscle,
    eventBus: GraphicLayerEventBus,
    logger: GraphicLayerLogger,
  ) {
    this.stage = stage;
    this.textLayers = textLayers;
    this.customAnimHost = customAnimHost;
    this.eventBus = eventBus;
    this.logger = logger;
  }

  async sync(input: GraphicLayerSyncInput): Promise<void> {
    const isCurrent = input.isCurrent ?? (() => true);
    try {
      await this.syncInternal(input, isCurrent);
    } catch (error) {
      if (!isCurrent()) return;
      // Invalidate before rethrowing. Other image promises from the failed
      // pass may still settle later; the new epoch prevents stale sprites from
      // attaching after a failed seek/export.
      this.stage.invalidateImageReconciliation?.();
      if (typeof this.customAnimHost.clear === 'function') {
        this.customAnimHost.clear();
      }
      throw error;
    }
  }

  private async syncInternal(
    input: GraphicLayerSyncInput,
    isCurrent: () => boolean,
  ): Promise<void> {
    const { scene, time, computeLayers, getCamera, resolvePathAsync } = input;
    if (!scene || !isCurrent()) return;

    const { images, textLayers } = computeLayers();
    this.textLayers.reconcileLayers(textLayers);

    if (this.customAnimHost.reconcileAtTime) {
      const activeCustomAnimations: Array<{
        key: string;
        file: string;
        duration: number;
        layer: LayerName;
        elapsed: number;
        startTime: number;
      }> = [];
      for (let index = 0; index < scene.timeline.length; index += 1) {
        if (!isCurrent()) return;
        const action = scene.timeline[index];
        if (action.action !== 'playCustomAnimation') continue;
        const startTime = action.time || 0;
        const duration = Math.max(0, typeof action.params.duration === 'number' ? action.params.duration : 5);
        if (time < startTime || time >= startTime + duration) continue;
        const file = typeof action.params.file === 'string' ? action.params.file.trim() : '';
        if (!file) {
          // Unavailable resources (missing external library entries) unwrap to
          // an empty path: skip the layer and let diagnostics explain it —
          // playback, seek, and export must keep running over degraded media.
          this.logger.warn(`Skipping custom animation at ${startTime}s: resource unavailable`);
          continue;
        }
        try {
          const resolvedFile = await resolvePathAsync(file);
          if (!isCurrent()) return;
          activeCustomAnimations.push({
            key: action._id ?? `custom-animation-${index}`,
            file: resolvedFile,
            duration,
            layer: action.params.layer ?? 'overlay',
            elapsed: Math.max(0, time - startTime),
            startTime,
          });
        } catch (error) {
          if (!isCurrent()) return;
          const message = `Failed to resolve custom animation asset "${file}": ${String(error)}. Choose an available animation resource and retry.`;
          this.logger.error(message, error);
          void this.eventBus.emit('toast:show', {
            id: `custom_asset_${Date.now()}_${index}`,
            message,
            type: 'error',
          });
          throw new Error(message);
        }
      }
      if (!isCurrent()) return;
      await this.customAnimHost.reconcileAtTime(activeCustomAnimations);
      if (!isCurrent()) return;
    }

    // Keep the existing lightweight mocks/host integrations usable while the
    // real StageManager supplies the full async image state seam.
    if (!this.stage.beginImageReconciliation || !this.stage.materializeImage) {
      return;
    }

    const validImages = new Map<string, RuntimeImageLayerState>();
    for (const [id, state] of images) {
      if (!state.file.trim()) {
        // Empty resource paths are authoring drafts. The validation daemon
        // reports them; runtime reconciliation leaves the layer absent.
        continue;
      }
      validImages.set(id, state);
    }

    if (!isCurrent()) return;
    const epoch = this.stage.beginImageReconciliation(new Set(validImages.keys()));
    await Promise.all(Array.from(validImages.values()).map(async (state) => {
      if (!isCurrent()) return;
      try {
        const runtimeFile = await resolvePathAsync(state.file);
        if (!isCurrent()) return;
        const materialized = await this.stage.materializeImage!({
          id: state.id,
          file: runtimeFile,
          position: state.position,
          scale: state.scale,
          rotation: state.rotation,
          opacity: state.opacity,
          zIndex: state.zIndex,
          z: state.z,
        }, epoch);
        if (!isCurrent()) return;
        if (!materialized) {
          throw new Error(
            this.stage.getImageLoadError?.(state.id)
              ?? `Image layer "${state.id}" could not be materialized for seek/export. Choose an available image resource and retry.`,
          );
        }
      } catch (error) {
        if (!isCurrent()) return;
        if (!this.stage.getImageLoadError?.(state.id)) {
          this.stage.reportImageError?.(state.id, state.file, error);
        }
        this.logger.error(`Failed to materialize image layer "${state.id}": ${String(error)}`, error);
        throw error instanceof Error ? error : new Error(String(error));
      }
    }));

    if (!isCurrent()) return;
    this.stage.updateImages?.(getCamera());
  }
}
