import { Live2DPerformanceRegistry } from './runtime/Live2DPerformanceRegistry';
import type { PreparedCompiledScene } from '../api/types/semantic-scene';
import type { PreparedPerformance } from './runtime/Live2DRuntimeContracts';
/**
 * AeonStagery — Live2D Model Resources
 *
 * Owns model loading, cancellation, pooling, and texture lifetime. Stage
 * and Bake orchestration borrow instances through loadCharacter and return
 * them through the ownership-bound release handle.
 */

import { resolveLive2DRuntimeCapabilities } from './live2d/runtime/Live2DRuntimeControlModule';
import { WmdlConfigRegistry } from './WmdlConfigRegistry';
import { Live2DPerformanceSourceReader } from '../services/live2d/Live2DPerformanceSourceReader';
import type { Live2DPerformanceReadResult } from '../services/live2d/Live2DPerformanceSources';
import { toLegacyLive2DModelData } from '../services/live2d/LegacyLive2DModelData';
import type * as PIXI from 'pixi.js';
import { getLive2DRuntimeAdapter, type Live2DRuntimeAdapter } from './Live2DRuntimeAdapter';
import { Live2DCompositeModel } from './Live2DCompositeModel';
import { getUnsupportedLive2DRuntimeMessage } from './Live2DRuntimeResolver';
import type { Live2DRuntimeDescriptor } from './Live2DRuntimeResolver';
import { resolveLive2DRuntimeDescriptor } from './Live2DRuntimeResolver';
import type { Live2DModelDisplayObject } from './runtime/Live2DRuntimeContracts';

export type Live2DResourceModel = Live2DModelDisplayObject;

export type LoadedLive2DModel = {
  model: Live2DResourceModel;
  modelUrl: string;
  runtime: Live2DRuntimeDescriptor;
  isCurrent: () => boolean;
  release: (disposition?: 'reuse' | 'discard') => void;
};

export class Live2DModelLoadError extends Error {
  constructor(message: string, readonly fullPath: string) {
    super(message);
    this.name = 'Live2DModelLoadError';
  }
}

type LoadRequest = {
  modelPath: string;
  sourcePath: string;
  epoch: number;
  cancelled: boolean;
  completed: boolean;
  reusable: boolean;
  promise: Promise<void>;
};

type OwnedModel = {
  url: string;
  runtime: Live2DRuntimeDescriptor;
  epoch: number;
  adapter: Live2DRuntimeAdapter;
  pooled: boolean;
  reusable: () => boolean;
  // Constituents are owned separately; the composite has no texture of its own.
  constituents?: Live2DResourceModel[];
  sourcePath?: string;
};

type WmdlConfig = {
  modelRelativePath: string;
  subModels?: { modelRelativePath: string; offsetX?: number; offsetY?: number }[];
};

export class Live2DModelResources {
  private _modelDataCache: Map<string, Promise<{ motions: string[], expressions: string[] }>> = new Map();
  private readonly pool = new Map<string, Live2DResourceModel[]>();
  private readonly preloads = new Map<string, Promise<void>>();
  private readonly loadVersions = new Map<string, number>();
  private readonly loads = new Map<string, LoadRequest>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly owned = new Map<Live2DResourceModel, OwnedModel>();
  private readonly textureRefs = new Map<string, number>();
  private performances: NonNullable<PreparedCompiledScene['live2dPerformances']> = [];
  private readonly performanceBindings = new Map<Live2DResourceModel, { registry: Live2DPerformanceRegistry; id: string; signature: string; keys: Set<string> }>();
  private readonly performanceTasks = new WeakMap<Live2DResourceModel, Promise<void>>();
  private readonly compatibilityReports = new Map<Live2DResourceModel, readonly PreparedPerformance[]>();
  private epoch = 0;
  private closed = false;
  private acquisitionVersion = 0;
  private wmdlConfigRegistry: WmdlConfigRegistry | null = null;

  constructor(
    private getBasePath: () => string,
    private getAdapter: (runtime: Live2DRuntimeDescriptor) => Live2DRuntimeAdapter = getLive2DRuntimeAdapter,
    private readonly purpose: 'stage' | 'bake' = 'stage',
  ) {}

  private readonly motionSelections = new Map<string, Map<string, NonNullable<PreparedCompiledScene['live2dMotionSelections']>[number]>>();

  async prepareMotionSampling(model: Live2DResourceModel, sourcePath: string, key: string): Promise<string> {
    let runtimeKey = key;
    const previous = this.performanceTasks.get(model) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      const selected = this.motionSelections.get(sourcePath)?.get(key);
      runtimeKey = selected?.runtimeKey ?? key;
      const bound = this.performanceBindings.get(model);
      if (!selected?.samplingResource || !bound || bound.keys.has(runtimeKey)) return;
      const report = await bound.registry.prepare(sourcePath, selected.samplingResource);
      if (!report.registered) throw new Error(report.compatibility.diagnostics.join('; '));
      bound.keys.add(runtimeKey);
      this.compatibilityReports.set(model, [...this.compatibilityReports.get(model) ?? [], report]);
    });
    this.performanceTasks.set(model, task);
    await task;
    return runtimeKey;
  }

  async configurePerformances(
    resources: NonNullable<PreparedCompiledScene['live2dPerformances']>,
    selections: NonNullable<PreparedCompiledScene['live2dMotionSelections']> = [],
  ): Promise<void> {
    this.performances = resources;
    this.motionSelections.clear();
    for (const selection of selections) {
      let model = this.motionSelections.get(selection.model);
      if (!model) { model = new Map(); this.motionSelections.set(selection.model, model); }
      model.set(selection.key, selection);
    }
    for (const [model, owner] of this.owned) {
      if (!owner.pooled && owner.sourcePath) await this.preparePerformances(model, owner.sourcePath);
    }
  }

  getPerformanceReports(): readonly PreparedPerformance[] {
    return [...this.compatibilityReports.values()].flat();
  }

  private clearPerformances(model: Live2DResourceModel): void {
    const bound = this.performanceBindings.get(model);
    if (bound) bound.registry.releaseModel(bound.id);
    this.performanceBindings.delete(model);
    this.compatibilityReports.delete(model);
  }

  private preparePerformances(model: Live2DResourceModel, sourcePath: string): Promise<void> {
    const previous = this.performanceTasks.get(model) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.registerPerformances(model, sourcePath));
    this.performanceTasks.set(model, task);
    return task;
  }

  private async registerPerformances(model: Live2DResourceModel, sourcePath: string): Promise<void> {
    const owner = this.owned.get(model);
    if (!owner || owner.pooled || owner.sourcePath !== sourcePath) return;
    const selected = this.performances.filter(item => item.model === sourcePath);
    const selections = [...this.motionSelections.get(sourcePath)?.values() ?? []];
    const signature = JSON.stringify([selected, selections]);
    if (this.performanceBindings.get(model)?.signature === signature) return;
    this.clearPerformances(model);
    if (!selected.length && !selections.some(item => item.samplingResource)) return;
    // WMDL external resources belong exclusively to its main concrete model.
    const concrete = owner.constituents?.[0] ?? model;
    const concreteOwner = this.owned.get(concrete)!;
    const runtimeFamily = concreteOwner.adapter.id === 'untitled-pixi-live2d-engine-cubism' ? 'cubism3-plus' : 'cubism2';
    const handle = concreteOwner.adapter.createModelHandle(sourcePath, concrete, { ...concreteOwner.runtime, runtimeFamily, adapterId: concreteOwner.adapter.id });
    const registry = new Live2DPerformanceRegistry();
    registry.bindModel(sourcePath, { handle, runtimeFamily });
    const keys = new Set<string>();
    this.performanceBindings.set(model, { registry, id: sourcePath, signature, keys });
    const reports: PreparedPerformance[] = [];
    try {
      for (const item of selected) {
        let report: PreparedPerformance;
        try {
          report = await registry.prepare(sourcePath, item.resource);
        } catch (error) {
          console.warn(`[Live2D] Skipping failed external performance "${item.resource.runtimeKey}" for "${sourcePath}":`, error);
          reports.push({
            resource: item.resource,
            compatibility: {
              status: 'incompatible',
              missingParameterIds: [],
              ignoredParameterIds: [],
              diagnostics: [error instanceof Error ? error.message : String(error)],
            },
            registered: false,
          });
          continue;
        }
        reports.push(report);
        if (!report.registered) {
          console.warn(
            `[Live2D] Skipping incompatible external performance "${item.resource.runtimeKey}" for "${sourcePath}": ${report.compatibility.diagnostics.join('; ')}`,
          );
          continue;
        }
        keys.add(item.resource.runtimeKey);
      }
      if (this.performanceBindings.get(model)?.registry === registry) this.compatibilityReports.set(model, reports);
    } catch (error) {
      if (this.performanceBindings.get(model)?.registry === registry) this.clearPerformances(model);
      throw error;
    }
  }

  public setWmdlConfigRegistry(registry: WmdlConfigRegistry): void {
    this.wmdlConfigRegistry = registry;
  }

  get hasPendingLoads(): boolean {
    return this.tasks.size > 0;
  }

  async waitForLoads(): Promise<void> {
    // Keep cancelled tasks until settlement: clear() must not hide in-flight work.
    while (this.tasks.size) await Promise.allSettled([...this.tasks]);
  }

  /**
   * Serialized per character. A cancelled/failed delivery is reclaimed here.
   * The caller checks isCurrent() after its asynchronous stage preparation.
   */
  async loadCharacter(
    id: string,
    modelPath: string,
    deliver: (loaded: LoadedLive2DModel) => Promise<void>,
    fallbackRenderer?: () => PIXI.Renderer,
    sourcePath: string = modelPath,
  ): Promise<void> {
    if (this.closed) return;
    const pending = this.loads.get(id);
    if (pending && (pending.modelPath !== modelPath || pending.sourcePath !== sourcePath)) {
      this.cancelLoad(id, 'discard');
    }
    const epoch = this.epoch;
    const version = this.acquisitionVersion;
    const slotVersion = this.loadVersions.get(id) ?? 0;
    const isValid = () => !this.closed && epoch === this.epoch
      && version === this.acquisitionVersion && slotVersion === (this.loadVersions.get(id) ?? 0);
    while (this.loads.has(id)) {
      const previous = this.loads.get(id)!;
      await previous.promise;
      if (!isValid()) return;
      if (previous.completed && !previous.cancelled) return;
    }
    if (!isValid()) return;
    const request: LoadRequest = {
      modelPath, sourcePath, epoch, cancelled: false, completed: false, reusable: true, promise: Promise.resolve(),
    };
    const isCurrent = () => !request.cancelled && isValid();
    this.loads.set(id, request);
    request.promise = this.track(async () => {
      let loaded: LoadedLive2DModel | null = null;
      let failed = false;
      try {
        if (!isCurrent()) return;
        loaded = await this.acquire(
          modelPath, request.epoch, isCurrent, fallbackRenderer, () => request.reusable, sourcePath,
        );
        if (!loaded || !isCurrent()) return;
        await deliver(loaded);
        // A stale entrance can finish normally after returning its model.
        // Only a delivery that still owns the model satisfies a queued load.
        request.completed = loaded.isCurrent();
      } catch (error) {
        failed = true;
        if (isCurrent()) throw error;
      } finally {
        // An exit can return the model during delivery. A new character may
        // already have borrowed it before this cancelled callback settles.
        if (loaded && !request.completed) {
          loaded.release(failed && this.purpose === 'bake' ? 'discard' : 'reuse');
        }
        if (this.loads.get(id) === request) this.loads.delete(id);
      }
    });
    await request.promise;
  }

  cancelLoad(id: string, disposition: 'reuse' | 'discard' = 'reuse'): void {
    this.loadVersions.set(id, (this.loadVersions.get(id) ?? 0) + 1);
    const request = this.loads.get(id);
    if (request) {
      request.cancelled = true;
      if (disposition === 'discard') request.reusable = false;
    }
  }

  /** Cancel this task's acquisition, retaining instances for subsequent tasks. */
  cancelLoads(): void {
    this.acquisitionVersion++;
    for (const request of this.loads.values()) request.cancelled = true;
  }

  /** Idempotent return; pooled instances retain their texture references. */
  private releaseModel(model: Live2DResourceModel, disposition: 'reuse' | 'discard' = 'reuse'): void {
    const owner = this.owned.get(model);
    if (!owner || owner.pooled) return;
    try {
      this.clearPerformances(model);
      model.parent?.removeChild(model);
      model.autoUpdate = false;
      for (const concrete of owner.constituents ?? [model]) {
        const concreteOwner = this.owned.get(concrete);
        concreteOwner?.adapter.createModelHandle(owner.url, concrete, concreteOwner.runtime).quiesce();
        Reflect.deleteProperty(concrete, '_characterEntry');
      }
      Reflect.deleteProperty(model, '_characterEntry');
      this.resetVisualState(model);
      const pool = this.pool.get(owner.url) ?? [];
      if (disposition === 'reuse' && owner.reusable() && !this.closed && owner.epoch === this.epoch && pool.length < 10) {
        owner.pooled = true;
        pool.push(model);
        this.pool.set(owner.url, pool);
        return;
      }
    } catch (error) {
      console.warn('[Live2D] Failed to recycle model:', error);
    }
    this.destroyOwnedModel(model, disposition === 'discard' || owner.epoch !== this.epoch);
  }

  /**
   * Cancel pending work and destroy pooled instances, preserving SDK/browser
   * textures shared with bake models. Borrowed instances live until returned.
   */
  clear(): void {
    this.epoch++;
    for (const request of this.loads.values()) request.cancelled = true;
    this.loads.clear();
    this.loadVersions.clear();
    this.preloads.clear();
    for (const pool of this.pool.values()) {
      for (const model of pool) this.destroyOwnedModel(model, true);
    }
    this.pool.clear();
  }

  /** Permanently invalidate acquisition and reclaim all existing ownership now. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clear();
    for (const model of [...this.owned.keys()]) this.destroyOwnedModel(model, true);
  }

  /** A concurrent caller waits for the same preload, including composed children. */
  async preloadModel(modelUrl: string): Promise<void> {
    if (this.closed) return;
    if (this.pool.get(modelUrl)?.length) return;
    const pending = this.preloads.get(modelUrl);
    if (pending) return pending;
    const epoch = this.epoch;
    const isCurrent = () => epoch === this.epoch;
    const task = this.track(async () => {
      try {
        const config = this.getWmdlConfig(modelUrl);
        if (config) {
          if (!config.modelRelativePath) return;
          for (const path of [config.modelRelativePath, ...(config.subModels ?? []).map(sub => sub.modelRelativePath)]) {
            if (!isCurrent()) return;
            if (path) await this.preloadModel(this.pathToUrl(path));
          }
          return;
        }
        const probe = await this.probeModelPath(modelUrl);
        if (!isCurrent()) return;
        const runtime = probe.runtime ?? resolveLive2DRuntimeDescriptor(modelUrl);
        const adapter = this.getAdapter(runtime);
        if (!runtime.supported) throw new Error(adapter.getUnsupportedMessage(modelUrl) ?? 'Unsupported Live2D runtime.');
        await adapter.init();
        if (!isCurrent() || !adapter.isReady()) return;
        const model = await this.createConcrete(modelUrl, runtime, epoch);
        this.releaseModel(model);
      } catch (error) {
        console.warn(`[Live2D] Preload failed for ${modelUrl}:`, error);
      } finally {
        if (this.preloads.get(modelUrl) === task) this.preloads.delete(modelUrl);
      }
    });
    this.preloads.set(modelUrl, task);
    return task;
  }

  private track(task: () => Promise<void>): Promise<void> {
    // Install ownership before any synchronous pool hit or callback can finish.
    const promise = Promise.resolve().then(task);
    this.tasks.add(promise);
    void promise.then(() => this.tasks.delete(promise), () => this.tasks.delete(promise));
    return promise;
  }

  private getWmdlConfig(path: string): WmdlConfig | undefined {
    return this.wmdlConfigRegistry?.get(path) as WmdlConfig | undefined;
  }

  private retainTexture(url: string): void {
    this.textureRefs.set(url, (this.textureRefs.get(url) ?? 0) + 1);
  }

  private releaseTexture(url: string): number {
    const count = Math.max(0, (this.textureRefs.get(url) ?? 1) - 1);
    if (count) this.textureRefs.set(url, count);
    else this.textureRefs.delete(url);
    return count;
  }

  private async createConcrete(
    url: string, runtime: Live2DRuntimeDescriptor, epoch: number, fallbackRenderer?: () => PIXI.Renderer,
  ): Promise<Live2DResourceModel> {
    // Reserve before await: an existing instance must not destroy textures while
    // another instance using that URL is still being constructed.
    this.retainTexture(url);
    const adapter = this.getAdapter(runtime);
    let model: Live2DResourceModel | null = null;
    try {
      try {
        model = await adapter.createModel(url, {
          autoHitTest: false, autoFocus: false, autoUpdate: false, idleMotionGroup: '',
        });
      } catch (error) {
        if (!resolveLive2DRuntimeCapabilities(runtime).supportsFallbackModel || !fallbackRenderer) throw error;
        console.warn(`[Live2D] Failed to load model ${url}, using placeholder`, error);
        model = adapter.createFallbackModel(fallbackRenderer());
      }
      if (!model) throw new Error(`Live2D runtime returned no model for ${url}`);
      this.owned.set(model, { url, runtime, adapter, epoch, pooled: false, reusable: () => true });
      this.resetVisualState(model);
      return model;
    } catch (error) {
      if (model && this.owned.has(model)) this.destroyOwnedModel(model, true);
      else this.releaseTexture(url);
      throw error;
    }
  }

  private async takeConcrete(
    url: string, runtime: Live2DRuntimeDescriptor, epoch: number, isCurrent: () => boolean,
    fallbackRenderer?: () => PIXI.Renderer, reusable: () => boolean = () => true,
  ): Promise<Live2DResourceModel | null> {
    const preload = this.preloads.get(url);
    if (preload) await preload;
    if (!isCurrent()) return null;
    const pool = this.pool.get(url);
    const model = pool?.pop() ?? await this.createConcrete(url, runtime, epoch, fallbackRenderer);
    if (pool && pool.length === 0 && this.pool.get(url) === pool) this.pool.delete(url);
    this.owned.set(model, { ...this.owned.get(model)!, pooled: false, reusable });
    if (!isCurrent()) {
      this.releaseModel(model);
      return null;
    }
    this.resetVisualState(model);
    return model;
  }

  private async acquire(
    modelPath: string, epoch: number, isCurrent: () => boolean, fallbackRenderer?: () => PIXI.Renderer,
    reusable: () => boolean = () => true, sourcePath: string = modelPath,
  ): Promise<LoadedLive2DModel | null> {
    if (!modelPath) return null;
    const probe = await this.probeModelPath(modelPath, sourcePath);
    if (!isCurrent()) return null;
    if (!probe.exists) {
      throw new Live2DModelLoadError('模型文件无法读取。', probe.fullPath || modelPath);
    }
    const runtime = probe.runtime ?? resolveLive2DRuntimeDescriptor(modelPath);
    const unsupported = getUnsupportedLive2DRuntimeMessage(modelPath, runtime);
    if (unsupported) throw new Live2DModelLoadError(unsupported, probe.fullPath);
    const adapter = this.getAdapter(runtime);
    await adapter.init();
    if (!isCurrent() || !adapter.isReady()) return null;
    const url = this.purpose === 'bake'
      ? this.pathToUrl(probe.fullPath || modelPath)
      : this.resolvedPathToUrl(probe.fullPath || modelPath);
    const config = this.getWmdlConfig(sourcePath) ?? this.getWmdlConfig(modelPath);
    const acquired: Live2DResourceModel[] = [];
    let model: Live2DResourceModel | null = null;
    try {
      // Recycle whole composites first, preserving their installed sync hooks.
      const pooled = this.pool.get(url);
      model = pooled?.pop() ?? null;
      if (pooled && !pooled.length) this.pool.delete(url);
      if (model) this.owned.set(model, { ...this.owned.get(model)!, pooled: false, reusable });
      else if (config) {
        if (!config.modelRelativePath || !resolveLive2DRuntimeCapabilities(runtime).supportsCompositeModels) {
          throw new Live2DModelLoadError('组合模型配置无效或运行时不受支持。', probe.fullPath);
        }
        const main = await this.takeConcrete(
          this.pathToUrl(config.modelRelativePath), resolveLive2DRuntimeDescriptor(config.modelRelativePath),
          epoch, isCurrent, undefined, reusable,
        );
        if (!main) return null;
        acquired.push(main);
        const subs: Live2DResourceModel[] = [];
        for (const sub of config.subModels ?? []) {
          if (!sub.modelRelativePath) continue;
          let child: Live2DResourceModel | null;
          try {
            child = await this.takeConcrete(
              this.pathToUrl(sub.modelRelativePath), resolveLive2DRuntimeDescriptor(sub.modelRelativePath),
              epoch, isCurrent, undefined, reusable,
            );
          } catch (error) {
            console.warn(`[Live2D] Failed to load sub-model: ${sub.modelRelativePath}`, error);
            if (!isCurrent()) return null;
            continue;
          }
          if (!child) return null;
          acquired.push(child);
          child.x = sub.offsetX ?? 0;
          child.y = sub.offsetY ?? 0;
          subs.push(child);
        }
        try {
          model = new Live2DCompositeModel(main, subs);
        } catch (error) {
          // Construction can install child sync hooks before failing. Those
          // children must never re-enter the pool with a partial owner.
          for (const concrete of acquired) this.releaseModel(concrete, 'discard');
          acquired.length = 0;
          throw error;
        }
        for (const child of acquired) delete this.owned.get(child)!.sourcePath;
        this.owned.set(model, { url, runtime, adapter, epoch, pooled: false, reusable, constituents: acquired.slice() });
      } else {
        model = await this.takeConcrete(url, runtime, epoch, isCurrent, fallbackRenderer, reusable);
        if (!model) return null;
      }
      if (!isCurrent()) return null;
      this.owned.get(model)!.sourcePath = sourcePath;
      await this.preparePerformances(model, sourcePath);
      if (!isCurrent()) return null;
      this.resetVisualState(model);
      const borrowed = model;
      const owner = this.owned.get(borrowed)!;
      return {
        model: borrowed, modelUrl: url, runtime,
        isCurrent: () => isCurrent() && this.owned.get(borrowed) === owner && !owner.pooled,
        release: (disposition = 'reuse') => {
          if (this.owned.get(borrowed) === owner) this.releaseModel(borrowed, disposition);
        },
      };
    } catch (error) {
      if (model) this.releaseModel(model);
      throw error;
    } finally {
      if (!model || !isCurrent()) {
        if (model) this.releaseModel(model);
        else for (const concrete of acquired) this.releaseModel(concrete);
      }
    }
  }

  private resetVisualState(model: Live2DResourceModel): void {
    model.visible = false;
    model.alpha = 0;
    model.filters = null;
    model.renderable = true;
    if ('tint' in model) model.tint = 0xFFFFFF;
    if (model instanceof Live2DCompositeModel) {
      for (const child of this.owned.get(model)?.constituents ?? []) {
        child.visible = true;
        child.alpha = 1;
        child.filters = null;
        child.renderable = true;
        if ('tint' in child) child.tint = 0xFFFFFF;
      }
    }
  }

  private destroyOwnedModel(model: Live2DResourceModel, keepSharedTextures: boolean): void {
    const owner = this.owned.get(model);
    if (!owner) return;
    this.clearPerformances(model);
    this.owned.delete(model);
    Reflect.deleteProperty(model, '_characterEntry');
    if (!owner.constituents) {
      try {
        model.autoUpdate = false;
        owner.adapter.createModelHandle(owner.url, model, owner.runtime).quiesce();
      } catch (error) {
        console.warn('[Live2D] Failed to quiesce owned model:', error);
      }
    }
    try {
      if (owner.constituents) {
        for (const child of owner.constituents) this.destroyOwnedModel(child, keepSharedTextures);
        // Constituent disposal already went through its own runtime adapter.
        model.removeChildren();
        if (model instanceof Live2DCompositeModel) {
          model.mainModel = null;
          model.subModels = [];
        }
        model.destroy();
      } else {
        const remaining = this.releaseTexture(owner.url);
        owner.adapter.createModelHandle(owner.url, model, owner.runtime).dispose({
          mode: this.purpose === 'bake' && owner.adapter.id === 'pixi-live2d-display-cubism2'
            ? 'soft-detach' : 'destroy',
          keepTextures: this.purpose === 'bake' || keepSharedTextures || remaining > 0, detach: true,
        });
      }
    } catch (error) {
      console.warn('[Live2D] Failed to destroy owned model:', error);
    }
  }

  /**
   * Helper to normalize and resolve paths to clean asset URLs
   */
  public pathToUrl(modelPath: string): string {
    let fullPath = this.normalizeModelPath(modelPath);
    const isAbsolute = fullPath.startsWith('asset://') || fullPath.startsWith('file://') || /^[a-zA-Z]:[/\\]/.test(fullPath) || fullPath.startsWith('/');
    if (!isAbsolute) {
      if (this.purpose === 'bake' && !this.getBasePath()) return fullPath;
      fullPath = `${this.getBasePath()}/${fullPath}`.replace(/\\/g, '/');
    }
    return this.resolvedPathToUrl(fullPath);
  }

  /**
   * Convert an already-resolved filesystem path to an asset URL.
   * Unlike normalizeModelPath(), this must preserve a leading slash on POSIX.
   */
  private resolvedPathToUrl(resolvedPath: string): string {
    let fullPath = resolvedPath.replace(/\\/g, '/').trim();
    if (fullPath.startsWith('asset://')) return fullPath;
    if (fullPath.startsWith('file://')) {
      fullPath = fullPath.slice('file://'.length);
      if (/^\/[a-zA-Z]:\//.test(fullPath)) fullPath = fullPath.slice(1);
    }
    return encodeURI(`asset://localhost/${fullPath}`);
  }

  private normalizeModelPath(modelPath: string): string {
    if (!modelPath) return modelPath;
    const normalized = modelPath.replace(/\\/g, '/').trim();
    if (this.purpose !== 'bake' && normalized.startsWith('/') && !normalized.startsWith('//') && !/^\/[a-zA-Z]:\//.test(normalized)) {
      return normalized.replace(/^\/+/, '');
    }
    return normalized;
  }

  private normalizeFilesystemPath(modelPath: string): string {
    let normalized = this.normalizeModelPath(modelPath).replace(/\\/g, '/').trim();

    if (normalized.startsWith('asset://localhost/')) {
      normalized = normalized.slice('asset://localhost/'.length);
    } else if (normalized.startsWith('asset:///')) {
      normalized = normalized.slice('asset:///'.length);
    } else if (normalized.startsWith('asset://')) {
      normalized = normalized.slice('asset://'.length).replace(/^\/+/, '');
    } else if (normalized.startsWith('file://')) {
      normalized = normalized.slice('file://'.length);
    }

    if (/^\/[a-zA-Z]:\//.test(normalized)) {
      normalized = normalized.slice(1);
    }

    try {
      return decodeURIComponent(normalized);
    } catch {
      return normalized;
    }
  }

  private async resolveModelFilePath(modelPath: string): Promise<string> {
    let fullPath = this.normalizeFilesystemPath(modelPath);
    const isAbsolute = fullPath.startsWith('asset://') || fullPath.startsWith('file://') || /^[a-zA-Z]:[/\\]/.test(fullPath) || fullPath.startsWith('/');
    if (!isAbsolute && !(this.purpose === 'bake' && !this.getBasePath())) {
      const projectResources = window.AeonStagery?.services?.projectResources;
      if (projectResources?.getCurrentProject?.()) {
        fullPath = await projectResources.resolveForRead(fullPath);
      } else {
        fullPath = `${this.getBasePath()}/${fullPath}`.replace(/\\/g, '/');
      }
    }
    if (fullPath.startsWith('file://')) {
      fullPath = fullPath.slice('file://'.length);
      if (/^\/[a-zA-Z]:\//.test(fullPath)) fullPath = fullPath.slice(1);
    }
    return fullPath.replace(/\\/g, '/');
  }

  private toAssetUrl(fullPath: string): string {
    return fullPath.startsWith('asset://') ? fullPath : encodeURI(`asset://localhost/${fullPath.replace(/\\/g, '/')}`);
  }

  private isAbsolutePath(pathValue: string): boolean {
    return pathValue.startsWith('asset://') ||
      pathValue.startsWith('file://') ||
      /^[a-zA-Z]:[/\\]/.test(pathValue) ||
      pathValue.startsWith('/');
  }

  private dirname(pathValue: string): string {
    const normalized = pathValue.replace(/\\/g, '/');
    const index = normalized.lastIndexOf('/');
    return index === -1 ? '' : normalized.slice(0, index);
  }

  private joinPath(baseDir: string, childPath: string): string {
    const child = childPath.replace(/\\/g, '/');
    if (this.isAbsolutePath(child)) return child;
    if (!baseDir) return child;
    return `${baseDir}/${child}`.replace(/\/+/g, '/');
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Raw model/WMDL JSON supports multiple SDK and extension formats; dynamic access stays in resource decoding before typed metadata is returned.
  private async readModelJson(modelPath: string, resolvedFullPath?: string): Promise<{ fullPath: string; json: any } | null> {
    if (!modelPath) return null;

    const fullPath = resolvedFullPath ?? await this.resolveModelFilePath(modelPath);
    const api = window.aeonStageryAPI;

    try {
      if (api && api.fs && api.fs.readTextFile) {
        const result = await api.fs.readTextFile(fullPath);
        if (result && result.success && result.data) {
          return { fullPath, json: JSON.parse(result.data) };
        }

        const fallbackPath = this.normalizeFilesystemPath(modelPath);
        if (fallbackPath && fallbackPath !== fullPath) {
          const fallbackResult = await api.fs.readTextFile(fallbackPath);
          if (fallbackResult && fallbackResult.success && fallbackResult.data) {
            return { fullPath: fallbackPath, json: JSON.parse(fallbackResult.data) };
          }
        }
        return null;
      }

      const response = await fetch(this.toAssetUrl(fullPath));
      if (!response.ok) return null;
      return { fullPath, json: await response.json() };
    } catch (err) {
      console.warn(`[Live2D] Failed to read model JSON from ${fullPath}:`, err);
      return null;
    }
  }

  private async probeModelPath(modelPath: string, sourcePath: string = modelPath): Promise<{ exists: boolean; fullPath: string; error?: string; runtime?: Live2DRuntimeDescriptor }> {
    if (!modelPath) {
      return { exists: false, fullPath: '', error: 'empty model path' };
    }

    const modelData = await this.readModelJson(modelPath);
    const registered = this.getWmdlConfig(sourcePath) ?? this.getWmdlConfig(modelPath);
    if (!modelData && (!registered || this.purpose === 'stage')) {
      return {
        // Bake retains path-only runtime detection when descriptor reads fail.
        exists: this.purpose === 'bake',
        runtime: this.purpose === 'bake' ? resolveLive2DRuntimeDescriptor(sourcePath) : undefined,
        fullPath: await this.resolveModelFilePath(modelPath),
        error: 'unable to read model file',
      };
    }

    const fullPath = modelData?.fullPath ?? await this.resolveModelFilePath(modelPath);
    const config = registered ?? modelData?.json;
    if (sourcePath.toLowerCase().endsWith('.wmdl') || registered) {
      if (!config || typeof config.modelRelativePath !== 'string' || !config.modelRelativePath.trim()) {
        return {
          exists: false,
          fullPath,
          error: 'invalid wmdl config: missing modelRelativePath',
        };
      }

      const wmdlDir = this.dirname(fullPath);
      const childPaths = [
        config.modelRelativePath,
        ...(Array.isArray(config.subModels)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Raw model/WMDL JSON supports multiple SDK and extension formats; dynamic access stays in resource decoding before typed metadata is returned.
          ? config.subModels.map((subModel: any) => subModel?.modelRelativePath).filter(Boolean)
          : []),
      ];
      for (const childPath of childPaths) {
        const childFullPath = registered
          ? await this.resolveModelFilePath(childPath) : this.joinPath(wmdlDir, childPath);
        const childData = await this.readModelJson(childFullPath);
        if (!childData && this.purpose === 'stage') continue;
        const childRuntime = resolveLive2DRuntimeDescriptor(childData?.fullPath ?? childPath, childData?.json);
        if (childRuntime.supported && !resolveLive2DRuntimeCapabilities(childRuntime).supportsCompositeModels) {
          return {
            exists: true,
            fullPath,
            runtime: {
              ...childRuntime,
              supported: false,
            },
            error: `composed ${childRuntime.runtimeFamily} models are not supported yet`,
          };
        }
        if (!childRuntime.supported) {
          return {
            exists: true,
            fullPath,
            runtime: childRuntime,
          };
        }
      }
    }

    return {
      exists: true,
      fullPath,
      runtime: resolveLive2DRuntimeDescriptor(sourcePath, config),
    };
  }

  /**
   * Source-aware, retryable reads without acquiring a model or using a warmed
   * WMDL config. New non-playing consumers can also construct the reader directly.
   */
  async getModelPerformanceSources(modelPath: string): Promise<Live2DPerformanceReadResult> {
    const reader = new Live2DPerformanceSourceReader({
      readFile: async (path) => {
        const fs = window.aeonStageryAPI?.fs;
        if (fs?.readTextFile) {
          const result = await fs.readTextFile(path);
          if (!result.success || result.data === undefined) throw new Error(result.error || `Unable to read ${path}`);
          return { path, data: result.data };
        }
        const response = await fetch(this.toAssetUrl(path));
        if (!response.ok) throw new Error(`Unable to read ${path}: HTTP ${response.status}`);
        return { path, data: await response.text() };
      },
    }, (reference) => reference.startsWith('/') ? Promise.resolve(reference) : this.resolveModelFilePath(reference));
    return reader.read(this.normalizeModelPath(modelPath));
  }

  /**
   * Static retrieval of motions/expressions from a model.json path.
   * This works even if the character is not loaded or on stage.
   */
  async getModelDataFromPath(modelPath: string): Promise<{ motions: string[], expressions: string[] }> {
    if (!modelPath) {
      console.warn('[Live2D] getModelDataFromPath called with empty modelPath, returning empty data');
      return { motions: [], expressions: [] };
    }

    // Keep prepared WMDL primary-model behavior for existing consumers. Cold
    // compositions can now be read from disk by the compatibility projection.
    if (modelPath.toLowerCase().endsWith('.wmdl')) {
      const wmdlConfig = this.getWmdlConfig(modelPath);
      if (wmdlConfig && wmdlConfig.modelRelativePath) {
        return this.getModelDataFromPath(wmdlConfig.modelRelativePath);
      }
    }

    // Resolve on each request so project switches and mount changes cannot reuse
    // data from a different file with the same relative model path.
    const fullPath = await this.resolveModelFilePath(modelPath);
    const modelUrl = this.toAssetUrl(fullPath);

    const cached = this._modelDataCache.get(modelUrl);
    if (cached) return cached;

    // Cache the entire read/parse operation, including in-flight requests.
    // Pin this read to the same resolved root as its cache key, even if a mount
    // is rebound while the request is in flight.
    const fetchTask = this.getModelPerformanceSources(modelUrl)
      .then((result) => {
        if (result.status !== 'ready') this._modelDataCache.delete(modelUrl);
        return toLegacyLive2DModelData(result);
      })
      .catch((err) => {
        this._modelDataCache.delete(modelUrl);
        console.error(`[Live2D] Failed to fetch model data from ${fullPath}:`, err);
        return { motions: [], expressions: [] };
      });

    this._modelDataCache.set(modelUrl, fetchTask);
    return fetchTask;
  }

  /** Resolve a catalog/resource motion key to the runtime group in a model. */
  public async resolveMotionKey(modelPath: string, requestedKey: string): Promise<string> {
    const key = requestedKey;
    if (!key.trim()) return key;
    const data = await this.getModelDataFromPath(modelPath);
    if (data.motions.includes(key)) return key;
    const leaf = key.split('/').at(-1) ?? key;
    const candidates = data.motions.filter((motion) => {
      const motionLeaf = motion.split('/').at(-1) ?? motion;
      return motionLeaf === leaf || motion.endsWith(`/${leaf}`);
    });
    return candidates.length === 1 ? candidates[0] : key;
  }
}
