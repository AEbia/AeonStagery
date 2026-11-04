import type { Live2DPerformanceReadResult } from './Live2DPerformanceSources';

/**
 * Transitional projection: legacy selectors see the primary model's groups,
 * while source-aware callers retain every composition member and read status.
 */
export function toLegacyLive2DModelData(result: Live2DPerformanceReadResult): { motions: string[]; expressions: string[] } {
  const primary = result.entries.filter(entry => entry.modelSource.composition.every(member => member.slot === 'modelRelativePath'));
  return {
    motions: primary.filter(entry => entry.identity.kind === 'motion').map(entry => entry.identity.key),
    expressions: primary.filter(entry => entry.identity.kind === 'expression').map(entry => entry.identity.key),
  };
}
