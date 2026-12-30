import type {
  CurrentSceneDocument,
  SceneStatement,
} from '../../api/types/semantic-scene';
import { PerformanceSceneContext } from '../live2d/PerformanceSceneContext';
import { sceneStatementDefinitionRegistry } from '../semantic-scene/SceneStatementDefinitionRegistry';
import type { IFileAccess } from './IFileAccess';

interface ResourceMotionModel {
  readonly directory: string;
  readonly groups: Record<string, unknown>;
}

/** External duration, or an exact native key to measure across the composition. */
export type ResourceMotionDurationResolver = (model: string, key: string) => Promise<
  number | { readonly nativeKey: string } | undefined
>;

/** Read one finite cycle even when the source file declares a looping motion. */
export function parseResourceMotionDuration(text: string): number {
  if (text.trimStart().startsWith('{')) {
    const json: unknown = JSON.parse(text);
    const duration = asRecord(asRecord(json)?.Meta)?.Duration;
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) return duration;
    throw new Error('Motion3 Meta.Duration must be finite and positive');
  }

  // Cubism 2 .mtn stores one value per frame. Its default sample rate is 30 Hz.
  let fps = 30;
  let frames = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const equal = line.indexOf('=');
    if (equal < 0) continue;
    const key = line.slice(0, equal).trim();
    const value = line.slice(equal + 1).trim();
    if (key === '$fps') {
      const declaredFps = Number(value);
      if (declaredFps > 5 && declaredFps < 121) fps = declaredFps;
    } else if (!key.startsWith('$') && key) {
      const samples = value.split(/[,\s]+/).filter(Boolean);
      if (samples.some((sample) => !Number.isFinite(Number(sample)))) {
        throw new Error('Invalid Cubism 2 motion samples');
      }
      frames = Math.max(frames, samples.length);
    }
  }
  const duration = frames / fps;
  if (fps > 0 && Number.isFinite(duration) && duration > 0) return duration;
  throw new Error('Cubism 2 motion has no finite positive duration');
}

/**
 * Materialize resource timing on a detached source before the pure compiler.
 * Caches live for one preparation only, so project, model and file changes are
 * observed on the next edit/load and failed reads can recover.
 */
export async function materializeResourceMotionDurations(
  scene: CurrentSceneDocument,
  fileAccess: IFileAccess,
  resolveModelPath: (reference: string) => Promise<string>,
  resolvePerformanceDuration?: ResourceMotionDurationResolver,
): Promise<void> {
  const resolver = new ResourceMotionDurationReader(fileAccess, resolveModelPath, resolvePerformanceDuration);
  const context = new PerformanceSceneContext(scene);

  // The context has already resolved the canonical order of entrances and
  // companions. Read independent files concurrently without flooding IPC.
  const events = context.events.values();
  const readDurations = async () => {
    for (const event of events) {
      const source = event.source;
      if (source.type !== 'characterPerformance') continue;
      const motion = source.params.motion;
      if (!motion || motion.kind !== 'resource') continue;
      const resolved = context.resolve(event.locator);
      const target = resolved.ok ? resolved.value.characterId : source.params.target;
      const model = resolved.ok ? resolved.value.model : undefined;
      let duration = motion.durationSeconds && motion.durationSeconds > 0 ? motion.durationSeconds : 1;
      try {
        if (!model) throw new Error('No model bound to the motion target');
        duration = await resolver.read(model, motion.key);
      } catch (error) {
        console.warn(`[Live2D] Cannot resolve duration for ${target ?? source.params.target}/${motion.key}; reserving ${duration}s`, error);
      }
      source.params.motion = { ...motion, durationSeconds: Math.max(duration, motion.fadeInSeconds ?? 0) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, context.events.length) }, readDurations));
  if (scene.meta.durationSeconds !== undefined) {
    let sceneEnd = 0;
    for (const { time, source } of context.events) {
      sceneEnd = Math.max(sceneEnd, time + sceneStatementDefinitionRegistry.temporalExtent(source as SceneStatement));
    }
    scene.meta.durationSeconds = Math.max(scene.meta.durationSeconds, sceneEnd);
  }
}

class ResourceMotionDurationReader {
  private readonly files = new Map<string, Promise<string>>();
  private readonly durations = new Map<string, Promise<number>>();
  private readonly models = new Map<string, Promise<ResourceMotionModel[]>>();

  constructor(
    private readonly fileAccess: IFileAccess,
    private readonly resolveModelPath: (reference: string) => Promise<string>,
    private readonly resolvePerformanceDuration?: ResourceMotionDurationResolver,
  ) {}

  read(model: string, key: string): Promise<number> {
    const cacheKey = JSON.stringify([model, key]);
    let result = this.durations.get(cacheKey);
    if (!result) {
      result = this.readDuration(model, key);
      this.durations.set(cacheKey, result);
    }
    return result;
  }

  private readText(path: string): Promise<string> {
    let result = this.files.get(path);
    if (!result) {
      result = this.fileAccess.readFile(path).then((file) => file.data);
      this.files.set(path, result);
    }
    return result;
  }

  private async readDuration(model: string, key: string): Promise<number> {
    const selected = await this.resolvePerformanceDuration?.(model, key);
    if (typeof selected === 'number') return selected;
    // Cache only the root traversal. Recursive WMDL reads must keep their
    // own ancestor sets for cycle detection.
    let pending = this.models.get(model);
    if (!pending) {
      pending = this.resolveModelPath(model).then(path => this.readModels(path, new Set()));
      this.models.set(model, pending);
    }
    const models = await pending;
    // Match runtime playback: resolve once across the whole composition, then
    // play only that exact group in each constituent model.
    let groupKey = (selected?.nativeKey ?? key).trim();
    if (!models.some(({ groups }) => Object.hasOwn(groups, groupKey))) {
      const availableGroups = [...new Set(models.flatMap(({ groups }) => Object.keys(groups)))];
      const leaf = groupKey.split('/').at(-1);
      const matches = availableGroups.filter((group) => group.split('/').at(-1) === leaf);
      if (matches.length === 1) groupKey = matches[0];
    }
    const durations = await Promise.allSettled(models.map(async ({ directory, groups }) => {
      const group = groups[groupKey];
      const definition = Array.isArray(group) ? asRecord(group[0]) : undefined;
      const file = definition?.File ?? definition?.file;
      if (typeof file !== 'string' || !file) throw new Error(`Motion ${key} has no source file`);
      return parseResourceMotionDuration(await this.readText(await this.fileAccess.join(directory, file)));
    }));
    const resolved = durations.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    if (resolved.length) return Math.max(...resolved);
    throw new Error(`Motion ${key} has no readable source file`);
  }

  private async readModels(modelPath: string, ancestors: ReadonlySet<string>): Promise<ResourceMotionModel[]> {
    if (ancestors.has(modelPath)) throw new Error('Cyclic Live2D composed model reference');
    if (ancestors.size >= 32) throw new Error('Live2D composed model nesting exceeds 32 levels');
    const json: unknown = JSON.parse(await this.readText(modelPath));
    const model = asRecord(json);
    if (!model) throw new Error('Invalid Live2D model JSON');
    const directory = await this.fileAccess.dirname(modelPath);
    if (typeof model.modelRelativePath === 'string') {
      const subModels = Array.isArray(model.subModels) ? model.subModels : [];
      const paths = [model.modelRelativePath, ...subModels.map((sub) => asRecord(sub)?.modelRelativePath)]
        .filter((path): path is string => typeof path === 'string' && !!path);
      const visited = new Set([...ancestors, modelPath]);
      const models = await Promise.allSettled(paths.map(async (path) =>
        this.readModels(await this.fileAccess.join(directory, path), visited)));
      const resolved = models.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
      if (resolved.length) return resolved;
      throw new Error('No readable constituent in composed model');
    }
    const groups = asRecord(asRecord(model.FileReferences)?.Motions) ?? asRecord(model.motions);
    return [{ directory, groups: groups ?? {} }];
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
