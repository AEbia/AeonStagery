import type { PerformanceCatalogSnapshot } from '../../services/live2d/Live2DPerformanceCatalog';
import type { Live2DPerformanceDeclaration } from '../../services/live2d/Live2DPerformanceSources';
import type { ExternalPerformanceCatalogEntry } from '../../services/live2d/ExternalPerformanceFiles';
import type { PerformancePackageFile } from '../../services/live2d/PerformancePackage';
import { parsePerformanceShortName } from '../../services/live2d/PerformancePackage';
import type { PerformancePackageCapability } from '../../services/live2d/PerformancePackageService';

export interface PerformanceItem {
  id: string;
  key: string;
  name: string;
  kind: 'motion' | 'expression';
  model: string;
  group: string;
  owner?: string;
  description?: string;
  namespace?: string;
  sourceKey?: string;
  source: string;
  browseOnly?: boolean;
  declaration?: Live2DPerformanceDeclaration;
  external?: ExternalPerformanceCatalogEntry;
  packageEntry?: { id: string; file: PerformancePackageFile; reference: string };
}
export const leafName = (key: string) => key.split('/').at(-1) || key;
const ownerOf = (key: string) => key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '';
const capabilityOwner = (entry: PerformancePackageCapability) => entry.owner
  ?? (entry.namespace ? parsePerformanceShortName(entry.key).owner ?? '' : ownerOf(entry.sourceKey));
// Reuse the numeric collation setup across comparisons in large resource lists.
const resourceNameCollator = new Intl.Collator(undefined, { numeric: true });

/** Labels are short; selection values retain the resolver's unambiguous spelling. */
export function performanceItems(snapshot: PerformanceCatalogSnapshot, model: string, preferredOwner?: string, browse = false, displayName?: string): PerformanceItem[] {
  const packages = (snapshot.packageEntries ?? []).filter(entry => entry.model === model);
  const owners = [...new Set([
    ...packages.map(capabilityOwner),
    ...snapshot.entries.filter(entry => entry.identity.model === model).map(entry => ownerOf(entry.identity.key)),
  ].filter(Boolean))];
  const packageOwners = [...new Set(packages.filter(entry => entry.namespace).map(capabilityOwner).filter(Boolean))];
  const namedOwner = matchPerformanceOwner('', packageOwners, undefined, displayName)
    ?? matchPerformanceOwner('', owners, undefined, displayName);
  preferredOwner = namedOwner ?? snapshot.modelOwners?.[model] ?? matchPerformanceOwner(model, owners, preferredOwner);
  const preferredPackageKinds = new Set(packages.filter(entry => entry.namespace && capabilityOwner(entry) === preferredOwner).map(entry => entry.kind));
  // The model source includes every native role, including borrowed prefixes.
  const nativeGroup = (kind: PerformanceItem['kind'], own: boolean, owner: string) =>
    !browse && preferredPackageKinds.has(kind) ? '模型自带' : own ? '当前角色' : owner || '通用';
  const identity = (entry: PerformancePackageCapability) => JSON.stringify([entry.namespace, entry.kind, entry.sourceKey, capabilityOwner(entry)]);
  const implicit = new Set(packages.filter(entry => !entry.key.includes('@')).map(identity));
  const coveredNativeKeys = new Set<string>();
  const result: PerformanceItem[] = [];
  for (const entry of packages) {
    if (entry.key.includes('@') && implicit.has(identity(entry))) continue;
    // Only a native short name replaces its original model entry. A package
    // can share that source key while remaining a separate selectable resource.
    if (!entry.namespace) coveredNativeKeys.add(`${entry.kind}:${entry.sourceKey}`);
    const owner = capabilityOwner(entry);
    const own = !!owner && owner === preferredOwner;
    result.push({ id: `package:${entry.kind}:${entry.key}`, key: entry.key, name: leafName(entry.sourceKey), kind: entry.kind, model,
      group: entry.namespace ? own ? '当前角色' : owner || '通用' : nativeGroup(entry.kind, own, owner), owner: owner || undefined, namespace: entry.namespace, sourceKey: entry.sourceKey, description: entry.description, source: entry.namespace ? `动作包 · ${entry.namespace}` : '模型自带' });
  }
  for (const entry of snapshot.entries) {
    if (entry.identity.model !== model || (entry.status !== 'selectable' && !(browse && entry.status === 'target-mismatch')) || coveredNativeKeys.has(`${entry.identity.kind}:${entry.identity.key}`)) continue;
    const owner = ownerOf(entry.identity.key);
    const own = !owner || (!!preferredOwner && (owner === preferredOwner || owner.endsWith('/' + preferredOwner)));
    result.push({ id: `model:${entry.identity.kind}:${entry.identity.key}`, key: entry.identity.key, name: leafName(entry.identity.key), kind: entry.identity.kind, model,
      group: nativeGroup(entry.identity.kind, own, owner), sourceKey: entry.identity.key, description: entry.annotations.map(annotation => annotation.description).filter(Boolean).join('；'), source: '模型自带', declaration: entry.declarations[0] });
  }
  for (const entry of snapshot.externalFiles) result.push({ id: `file:${entry.identity.kind}:${entry.identity.reference}`, key: entry.identity.reference, name: leafName(entry.name), kind: entry.identity.kind, model,
    group: '独立文件', description: entry.annotations?.map(annotation => annotation.description).filter(Boolean).join('；'), source: '仅浏览、不可应用', browseOnly: true, external: entry });
  return result.sort((a, b) => Number(b.group === '当前角色') - Number(a.group === '当前角色') || Number(a.browseOnly ?? false) - Number(b.browseOnly ?? false) || a.group.localeCompare(b.group) || Number(b.source.startsWith('动作包')) - Number(a.source.startsWith('动作包')) || resourceNameCollator.compare(a.name, b.name));
}

/** Prefer exact directory segments; a leaf match is admitted only when unique. */
export function matchPerformanceOwner(model: string, owners: readonly string[], hint?: string, displayName?: string): string | undefined {
  const name = displayName?.trim().toLocaleLowerCase();
  if (name) {
    const exact = owners.filter(owner => owner.toLocaleLowerCase() === name);
    if (exact.length === 1) return exact[0];
    const leaves = owners.filter(owner => leafName(owner).toLocaleLowerCase() === name);
    if (leaves.length === 1) return leaves[0];
  }
  let path = model;
  try { path = decodeURI(path); } catch { /* Retain literal percent signs in local filenames. */ }
  path = '/' + path.replace(/\\/g, '/').toLocaleLowerCase();
  const exact = owners.filter(owner => path.includes('/' + owner.toLocaleLowerCase() + '/')).sort((a, b) => b.length - a.length);
  if (exact.length) return exact[0];
  const leaves = owners.filter(owner => path.includes('/' + leafName(owner).toLocaleLowerCase() + '/'));
  if (leaves.length === 1) return leaves[0];
  const hinted = owners.filter(owner => owner === hint || (hint && owner.endsWith('/' + hint)));
  return hinted.length === 1 ? hinted[0] : undefined;
}
