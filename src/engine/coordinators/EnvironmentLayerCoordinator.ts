import type { CameraState } from '../../api/types/camera';
import type { TransformationProxy } from '../actions/types';
import { BACKGROUND_LAYER_ID, type EnvironmentLayerRenderState } from '../environmentLayerModel';
import { toEnvironmentRenderPlan, type EnvironmentLayerRenderPlanEntry } from '../EnvironmentLayerRuntime';

export interface EnvironmentStageMuscle {
  applyEnvironmentLayerTransform(
    layerId: string,
    proxy: TransformationProxy,
    camera: Pick<CameraState, 'position' | 'zoom'>,
  ): void;
  clearEnvironmentLayer(layerId: string): void;
  renderEnvironmentLayer(
    state: EnvironmentLayerRenderPlanEntry & TransformationProxy,
    camera: Pick<CameraState, 'position' | 'zoom'>,
  ): Promise<unknown>;
}

export interface EnvironmentLayerLogger {
  error(message: string, ...args: unknown[]): void;
}

function createDefaultEnvironmentProxy(): TransformationProxy {
  return { x: 0.5, y: 0.5, scale: 1, rotation: 0, opacity: 1, z: 0 };
}

/**
 * Coordinates environment layer proxies, inspector preview transforms, and
 * playback/seek reconciliation against StageManager.
 */
export class EnvironmentLayerCoordinator {
  public backgroundProxy: TransformationProxy = createDefaultEnvironmentProxy();
  public readonly proxies = new Map<string, TransformationProxy>();
  private readonly playbackErrors = new Map<string, string>();
  private readonly stage: EnvironmentStageMuscle;
  private readonly logger: EnvironmentLayerLogger;

  constructor(stage: EnvironmentStageMuscle, logger: EnvironmentLayerLogger) {
    this.stage = stage;
    this.logger = logger;
  }

  resetProxies(): void {
    this.backgroundProxy = createDefaultEnvironmentProxy();
    this.proxies.clear();
    this.proxies.set(BACKGROUND_LAYER_ID, this.backgroundProxy);
  }

  previewTransform(
    layerId: string,
    updates: Partial<TransformationProxy>,
    camera: Pick<CameraState, 'position' | 'zoom'>,
  ): void {
    const proxy = this.proxies.get(layerId);
    if (!proxy) return;
    Object.assign(proxy, updates);
    this.stage.applyEnvironmentLayerTransform(layerId, proxy, camera);
  }

  async sync(
    environmentLayers: Map<string, EnvironmentLayerRenderState>,
    camera: Pick<CameraState, 'position' | 'zoom'>,
    syncProxies: boolean,
    resolvePath: (path: string) => string,
  ): Promise<void> {
    if (syncProxies) this.playbackErrors.clear();
    const environmentRenderPlan = toEnvironmentRenderPlan({
      background: environmentLayers.get(BACKGROUND_LAYER_ID) ?? null,
      environmentLayers,
    });
    const activeLayerIds = new Set(environmentRenderPlan.entries.map((entry) => entry.layerId));
    for (const layerId of this.proxies.keys()) {
      if (!activeLayerIds.has(layerId)) {
        this.stage.clearEnvironmentLayer(layerId);
        this.playbackErrors.delete(layerId);
      }
    }

    await Promise.all(environmentRenderPlan.entries.map((layerState) => {
      const layerId = layerState.layerId;
      const imageSignature = JSON.stringify(layerState.images.map((entry) => entry.image));
      // A missing resource should report once during playback, then retry on
      // an explicit seek or a different image rather than toast on every frame.
      if (!syncProxies && this.playbackErrors.get(layerId) === imageSignature) return;
      const proxy = this.proxies.get(layerId) ?? createDefaultEnvironmentProxy();
      // Keep the proxy identity: scheduled tweens still reference it when a
      // seek crosses a layer's entrance/removal and playback resumes.
      this.proxies.set(layerId, proxy);
      if (syncProxies) {
        if (layerState.x !== undefined) proxy.x = layerState.x;
        if (layerState.y !== undefined) proxy.y = layerState.y;
        if (layerState.scale !== undefined) proxy.scale = layerState.scale;
        if (layerState.rotation !== undefined) proxy.rotation = layerState.rotation;
        if (layerState.opacity !== undefined) proxy.opacity = layerState.opacity;
        if (layerState.z !== undefined) proxy.z = layerState.z;
      }
      return this.stage.renderEnvironmentLayer({
        ...layerState,
        ...proxy,
        images: layerState.images.map((entry) => ({
          ...entry,
          image: resolvePath(entry.image),
        })),
      }, camera).catch((error) => {
        if (syncProxies) throw error;
        if (this.playbackErrors.get(layerId) !== imageSignature) {
          this.playbackErrors.set(layerId, imageSignature);
          this.logger.error(`Failed to reconcile environment layer "${layerId}":`, error);
        }
      });
    }));
  }
}
