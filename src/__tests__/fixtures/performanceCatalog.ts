import { Live2DPerformanceCatalog } from '../../services/live2d/Live2DPerformanceCatalog';
import { createModelCapabilityPort } from '../../services/ai-authoring/ModelCapabilityPort';
import type { PerformanceProfileProvider } from '../../services/ai-authoring/performance';

export function modelDeclaration(motions: readonly string[], expressions: readonly string[] = []): string {
  return JSON.stringify({ FileReferences: {
    Motions: Object.fromEntries(motions.map(key => [key, [{ File: `${key}.motion3.json` }]])),
    Expressions: expressions.map(Name => ({ Name, File: `${Name}.exp3.json` })),
  } });
}

export function performanceCatalogFixture(input: {
  motions?: readonly string[];
  expressions?: readonly string[];
  provider?: PerformanceProfileProvider | null;
} = {}) {
  const files = new Map([['default.model3.json', modelDeclaration(input.motions ?? [], input.expressions)]]);
  const catalog = new Live2DPerformanceCatalog({ readFile: async path => {
    const data = files.get(path);
    if (data === undefined) throw new Error(`Missing file: ${path}`);
    return { path, data };
  } }, async reference => reference);
  const port = createModelCapabilityPort(catalog, () => ({ profileProvider: input.provider }));
  return { files, catalog, port };
}
