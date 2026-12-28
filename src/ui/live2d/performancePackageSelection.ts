import type { PerformancePackageDraftEntry } from '../../services/live2d/PerformancePackageAuthoring';
import { modelPerformanceSourceId } from '../../services/live2d/PerformancePackageAuthoring';
import type { Live2DPerformanceSource } from '../../services/live2d/Live2DPerformanceSources';
import type { PerformancePackageEntry } from '../../services/live2d/PerformancePackage';
import { leafName, type PerformanceItem } from './performanceBrowserModel';

export interface PackageResourceCandidate {
  readonly id: string;
  readonly name: string;
  readonly kind: PerformancePackageDraftEntry['kind'];
  readonly sourceKey: string;
  readonly description?: string;
  readonly source: PerformancePackageDraftEntry['source'];
  readonly preview: PerformanceItem;
}

export const packageSelectionIdentity = (source: PerformancePackageDraftEntry['source']) => JSON.stringify(source);

export function modelResourceCandidate(model: string, resource: Live2DPerformanceSource): PackageResourceCandidate {
  const source = { kind: 'model' as const, model, resourceId: modelPerformanceSourceId(resource) };
  const key = resource.identity.key;
  return { id: packageSelectionIdentity(source), name: leafName(key), kind: resource.identity.kind, sourceKey: key, source,
    preview: { id: packageSelectionIdentity(source), key, name: leafName(key), model, kind: resource.identity.kind,
      sourceKey: key, group: key.slice(0, key.lastIndexOf('/')), source: leafName(model), declaration: resource.declarations[0] },
  };
}

export function savedResourceCandidate(entry: PerformancePackageEntry, namespace: string, root: string): PackageResourceCandidate {
  const source = { kind: 'package' as const, entryId: entry.id };
  return { id: packageSelectionIdentity(source), name: entry.name, kind: entry.kind, sourceKey: entry.sourceKey,
    description: entry.description, source,
    preview: { id: entry.id, key: `${namespace}@${entry.owner ? `${entry.owner}:` : ''}${entry.name}`, name: entry.name,
      model: '', kind: entry.kind, group: entry.owner ?? '通用', namespace, sourceKey: entry.sourceKey, source: namespace,
      packageEntry: { id: entry.id, file: entry.files[0], reference: `${root}/${entry.files[0].file}` } },
  };
}
