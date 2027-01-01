import type { RuntimeTimelineScene } from '../RuntimeTimelineScene';
import type { CharacterInfo } from '../../api/types/character';
import type { MotionCurveCacheSource } from '../live2d/motionCurveCache';
import type { Live2DMotionSamplingResult } from '../runtime/Live2DRuntimeContracts';

export interface ScenePrewarmLogger {
  trace(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface ScenePrewarmLive2DMuscle {
  matchesLoadedModel?(id: string, runtimePath: string): boolean;
  preloadModel(id: string, runtimePath: string): Promise<unknown>;
  getCharacterInfo(id: string): CharacterInfo | null;
  sampleMotion(
    id: string,
    motionKey: string,
    options: { fps: number; zeroSourceFades?: boolean; skipMissingParameters?: boolean },
  ): Promise<Live2DMotionSamplingResult>;
}

export interface ScenePrewarmCurveCacheMuscle {
  ensure(source: MotionCurveCacheSource): Promise<unknown>;
  readonly size: number;
}

export function resolveResourceMotionKey(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const candidate = value as { kind?: unknown; key?: unknown };
    if (candidate.kind === 'resource' && typeof candidate.key === 'string') return candidate.key.trim();
  }
  return '';
}

/**
 * Best-effort background pre-warming of Live2D model assets and resource
 * motion curve caches for a runtime timeline scene.
 */
export class ScenePrewarmer {
  private live2D: ScenePrewarmLive2DMuscle;
  private curveCache: ScenePrewarmCurveCacheMuscle;
  private logger: ScenePrewarmLogger;

  constructor(
    live2D: ScenePrewarmLive2DMuscle,
    curveCache: ScenePrewarmCurveCacheMuscle,
    logger: ScenePrewarmLogger,
  ) {
    this.live2D = live2D;
    this.curveCache = curveCache;
    this.logger = logger;
  }

  async prewarmModels(
    scene: RuntimeTimelineScene | null,
    resolvePathAsync: (path: string) => Promise<string>,
  ): Promise<void> {
    if (!scene) return;

    const modelsToLoad = new Map<string, string>();
    for (const action of scene.timeline) {
      if (action.action === 'addCharacter' && action.params?.id && action.params?.model) {
        try {
          const runtimePath = await resolvePathAsync(action.params.model);
          const normalizedPath = runtimePath.replace(/\\/g, '/').trim();
          if (!modelsToLoad.has(normalizedPath)) {
            modelsToLoad.set(normalizedPath, action.params.id);
          }
        } catch (error) {
          this.logger.warn(`Failed to resolve model for pre-warming "${action.params.model}": ${String(error)}`);
        }
      }
    }

    if (modelsToLoad.size === 0) return;

    this.logger.trace(
      `Pre-warming ${modelsToLoad.size} unique model resources in background...`,
      'color: #0f0; font-weight: bold;',
    );

    // Don't call addCharacter directly (it would add to the stage).
    // Trigger low-level Live2DModel.from via Live2DManager instead.
    // Live2DManager.init() ensures SDK readiness; browser cache + Promise locks handle the rest.
    // Use silent preload for deeper background warming.
    // Models the soft cleanup already retained are skipped entirely, so a
    // same-scene reload resolves within microtasks instead of awaiting new
    // model loads (no black-frame paint gap before the restore seek).
    await Promise.all(Array.from(modelsToLoad.entries()).map(async ([runtimePath, id]) => {
      if (this.live2D.matchesLoadedModel?.(id, runtimePath)) return;
      try {
        await this.live2D.preloadModel(id, runtimePath);
      } catch (error) {
        this.logger.warn(`Failed to pre-warm model "${runtimePath}": ${String(error)}`);
      }
    }));
  }

  async prewarmMotionCurves(script: RuntimeTimelineScene): Promise<void> {
    const requiredByCharacter = new Map<string, Set<string>>();

    for (const action of script.timeline) {
      if (action.action !== 'playMotion') continue;
      const id = typeof action.params?.id === 'string' ? action.params.id : '';
      const motionKey = resolveResourceMotionKey(action.params?.motion);
      if (!id || !motionKey) continue;
      let keys = requiredByCharacter.get(id);
      if (!keys) {
        keys = new Set();
        requiredByCharacter.set(id, keys);
      }
      keys.add(motionKey);
    }

    if (requiredByCharacter.size === 0) return;

    const fps = script.meta.fps ?? 60;
    const tasks: Promise<void>[] = [];
    for (const [id, keys] of requiredByCharacter) {
      const entry = this.live2D.getCharacterInfo(id);
      if (!entry) continue;
      for (const motionKey of keys) {
        const source = {
          adapterId: entry.adapterId,
          modelRuntimePath: entry.modelPath,
          motionKey,
          fps,
          sample: (options: { fps: number; zeroSourceFades?: boolean; skipMissingParameters?: boolean }) =>
            this.live2D.sampleMotion(id, motionKey, options),
        } satisfies MotionCurveCacheSource;
        tasks.push(
          this.curveCache.ensure(source).then(() => undefined, (error) => {
            this.logger.warn(`[MotionCurveCache] Pre-warm failed for "${id}/${motionKey}": ${String(error)}`);
          }),
        );
      }
    }

    if (tasks.length > 0) {
      this.logger.debug(`Pre-warming ${tasks.length} resource motion curve cache entr${tasks.length === 1 ? 'y' : 'ies'}...`);
      await Promise.all(tasks);
      const cached = this.curveCache.size;
      this.logger.debug(`Resource motion curve cache pre-warm complete: ${cached} entr${cached === 1 ? 'y' : 'ies'} cached (of ${tasks.length} requested)`);
    }
  }
}
