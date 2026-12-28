import type { CurrentSceneDocument } from '../../api/types/semantic-scene';
import { PerformanceSceneContext } from './PerformanceSceneContext';
import type { PerformancePackageEntry } from './PerformancePackage';

/** Conservative preflight includes dynamic short names; never silently rewrites scene intent. */
export function findPerformanceUsages(document: CurrentSceneDocument | null, packageId: string, entries: readonly PerformancePackageEntry[]) {
  if (!document) return [];
  const keys = new Set(entries.flatMap(entry => [entry.name, `${packageId}@${entry.name}`,
    ...(entry.owner ? [`${entry.owner}:${entry.name}`, `${packageId}@${entry.owner}:${entry.name}`, `${entry.owner.split('/').at(-1)}:${entry.name}`] : [])]));
  const hasReference = (value: unknown): boolean => {
    if (typeof value === 'string') return keys.has(value);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, item]) => (key === 'key' || key === 'expression') && typeof item === 'string' && keys.has(item)
      || typeof item === 'object' && hasReference(item));
  };
  return new PerformanceSceneContext(document).events.filter(event => hasReference(event.source.params)).map(event => ({ locator: event.locator, time: event.time }));
}

/** Also inspect saved scenes; the active document replaces its on-disk snapshot. */
export async function findProjectPerformanceUsages(
  project: import('../../api/types/project').ProjectState | null,
  document: CurrentSceneDocument | null,
  files: Pick<import('../io/IFileAccess').IFileAccess, 'readFile' | 'join' | 'exists'>,
  packageId: string,
  entries: readonly PerformancePackageEntry[],
): Promise<readonly { scene: string; count: number }[]> {
  const result = [{ scene: document?.meta.title || '当前场景', count: findPerformanceUsages(document, packageId, entries).length }];
  const keys = new Set(entries.flatMap(entry => [entry.name, `${packageId}@${entry.name}`,
    ...(entry.owner ? [`${entry.owner}:${entry.name}`, `${packageId}@${entry.owner}:${entry.name}`, `${entry.owner.split('/').at(-1)}:${entry.name}`] : [])]));
  const count = (value: unknown): number => {
    if (!value || typeof value !== 'object') return 0;
    return Object.entries(value).reduce((total, [key, item]) => total + ((key === 'key' || key === 'expression') && typeof item === 'string' && keys.has(item) ? 1 : count(item)), 0);
  };
  for (const scene of project?.metadata.scenes ?? []) {
    if (scene.id === document?.sceneId) continue;
    const file = await files.join(project!.rootPath, scene.path);
    if (!await files.exists(file)) throw new Error(`无法核对场景「${scene.name}」：文件缺失，请恢复后重试。`);
    result.push({ scene: scene.name, count: count(JSON.parse((await files.readFile(file)).data)) });
  }
  return result.filter(item => item.count > 0);
}
