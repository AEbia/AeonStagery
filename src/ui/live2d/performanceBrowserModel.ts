import type { PerformanceCatalogSnapshot } from '../../services/live2d/Live2DPerformanceCatalog';
import type { Live2DPerformanceDeclaration } from '../../services/live2d/Live2DPerformanceSources';
import type { ExternalPerformanceCatalogEntry } from '../../services/live2d/ExternalPerformanceFiles';
import type { PerformancePackageFile } from '../../services/live2d/PerformancePackage';
import { parsePerformanceShortName } from '../../services/live2d/PerformancePackage';
import type { PerformancePackageCapability } from '../../services/live2d/PerformancePackageService';
import { performanceIntentLabel, performanceVariantName } from './performanceNavigation';

export type PerformanceOrigin = 'package' | 'native' | 'external';

export interface PerformanceItem {
  id: string;
  key: string;
  name: string;
  kind: 'motion' | 'expression';
  model: string;
  group: string;
  /** Orthogonal source tier: package (动作包), native (模型自带), or external (独立文件). */
  origin?: PerformanceOrigin;
  /** True when matched to the active character / model binding. */
  isCurrentCharacter?: boolean;
  owner?: string;
  description?: string;
  namespace?: string;
  /** Human-readable package name (falls back to namespace id when absent). */
  packageName?: string;
  sourceKey?: string;
  source: string;
  browseOnly?: boolean;
  declaration?: Live2DPerformanceDeclaration;
  external?: ExternalPerformanceCatalogEntry;
  packageEntry?: { id: string; file: PerformancePackageFile; reference: string };
}

export interface PerformanceSearchGroup {
  readonly id: 'current-package' | 'other-package' | 'native';
  readonly label: string;
  readonly items: readonly PerformanceItem[];
}

export const PUBLIC_ROLE_GROUP = '公共';

export const leafName = (key: string) => key.split('/').at(-1) || key;
const ownerOf = (key: string) => key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '';

type NamedPackageCapability = PerformancePackageCapability & { readonly packageName?: string };

const capabilityOwner = (entry: PerformancePackageCapability) => entry.owner
  ?? (entry.namespace ? parsePerformanceShortName(entry.key).owner ?? '' : ownerOf(entry.sourceKey));

// Reuse the numeric collation setup across comparisons in large resource lists.
const resourceNameCollator = new Intl.Collator(undefined, { numeric: true });

export function itemOriginOf(
  item: Pick<PerformanceItem, 'origin' | 'namespace' | 'browseOnly' | 'external' | 'source'>,
): PerformanceOrigin {
  if (item.origin) return item.origin;
  if (item.browseOnly || item.external) return 'external';
  if (item.namespace || item.source.startsWith('动作包')) return 'package';
  return 'native';
}

/** Extract a clean, human-readable label for triggers and selection bars without raw pkg@owner: prefixes. */
export function formatPerformanceTriggerLabel(value: string, items?: readonly PerformanceItem[]): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (items) {
    const matched = items.find(item => item.key === value || item.key === trimmed);
    if (matched) {
      const desc = matched.description?.trim();
      return desc || matched.name;
    }
  }
  try {
    return parsePerformanceShortName(trimmed).name;
  } catch {
    return leafName(trimmed);
  }
}

function resolveOriginOwner(
  owners: readonly string[],
  model: string,
  boundOwner: string | undefined,
  preferredHint: string | undefined,
  displayName: string | undefined,
): string | undefined {
  if (!owners.length) return undefined;
  if (boundOwner) {
    if (owners.includes(boundOwner)) return boundOwner;
    const boundMatch = matchPerformanceOwner('', owners, boundOwner, boundOwner);
    if (boundMatch) return boundMatch;
    if (boundOwner.includes('/')) {
      const boundLeaf = leafName(boundOwner).toLocaleLowerCase();
      const flatMatches = owners.filter(owner => !owner.includes('/') && owner.toLocaleLowerCase() === boundLeaf);
      if (flatMatches.length === 1) return flatMatches[0];
    }
  }
  const named = matchPerformanceOwner('', owners, undefined, displayName);
  if (named) return named;
  return matchPerformanceOwner(model, owners, preferredHint);
}

/**
 * Build selectable performance items with orthogonal source (`origin`) and character/role (`group`).
 * Model-native entries preserve their per-character prefix groups even when packages are present.
 */
export function performanceItems(
  snapshot: PerformanceCatalogSnapshot,
  model: string,
  preferredOwner?: string,
  browse = false,
  displayName?: string,
  packageNames?: ReadonlyMap<string, string>,
): PerformanceItem[] {
  const packages = (snapshot.packageEntries ?? []).filter(entry => entry.model === model);
  const packageOwners = [...new Set(packages.filter(entry => entry.namespace).map(capabilityOwner).filter(Boolean))];
  const nativeOwners = [...new Set([
    ...packages.filter(entry => !entry.namespace).map(capabilityOwner),
    ...snapshot.entries.filter(entry => entry.identity.model === model).map(entry => ownerOf(entry.identity.key)),
  ].filter(Boolean))];
  const boundOwner = snapshot.modelOwners?.[model];
  const packagePreferredOwner = resolveOriginOwner(packageOwners, model, boundOwner, preferredOwner, displayName);
  const nativePreferredOwner = resolveOriginOwner(nativeOwners, model, boundOwner, preferredOwner, displayName);

  const identity = (entry: PerformancePackageCapability) => JSON.stringify([entry.namespace, entry.kind, entry.sourceKey, capabilityOwner(entry)]);
  const implicit = new Set(packages.filter(entry => !entry.key.includes('@')).map(identity));
  const coveredNativeKeys = new Set<string>();
  const result: PerformanceItem[] = [];

  for (const rawEntry of packages) {
    const entry = rawEntry as NamedPackageCapability;
    if (entry.key.includes('@') && implicit.has(identity(entry))) continue;
    const owner = capabilityOwner(entry);
    if (!entry.namespace) {
      coveredNativeKeys.add(`${entry.kind}:${entry.sourceKey}`);
      const own = !owner || (!!nativePreferredOwner && (owner === nativePreferredOwner || owner.endsWith('/' + nativePreferredOwner)));
      result.push({
        id: `package:${entry.kind}:${entry.key}`,
        key: entry.key,
        name: leafName(entry.sourceKey),
        kind: entry.kind,
        model,
        origin: 'native',
        isCurrentCharacter: own,
        group: own ? '当前角色' : owner || '模型默认',
        owner: owner || undefined,
        namespace: '',
        sourceKey: entry.sourceKey,
        description: entry.description,
        source: '模型自带',
      });
      continue;
    }
    const own = !!owner && owner === packagePreferredOwner;
    const humanPackageName = entry.packageName?.trim() || packageNames?.get(entry.namespace) || entry.namespace;
    result.push({
      id: `package:${entry.kind}:${entry.key}`,
      key: entry.key,
      name: leafName(entry.sourceKey),
      kind: entry.kind,
      model,
      origin: 'package',
      isCurrentCharacter: own,
      group: own ? '当前角色' : owner || PUBLIC_ROLE_GROUP,
      owner: owner || undefined,
      namespace: entry.namespace,
      packageName: humanPackageName,
      sourceKey: entry.sourceKey,
      description: entry.description,
      source: `动作包 · ${humanPackageName}`,
    });
  }

  for (const entry of snapshot.entries) {
    if (entry.identity.model !== model || (entry.status !== 'selectable' && !(browse && entry.status === 'target-mismatch')) || coveredNativeKeys.has(`${entry.identity.kind}:${entry.identity.key}`)) continue;
    const owner = ownerOf(entry.identity.key);
    const own = !owner || (!!nativePreferredOwner && (owner === nativePreferredOwner || owner.endsWith('/' + nativePreferredOwner)));
    result.push({
      id: `model:${entry.identity.kind}:${entry.identity.key}`,
      key: entry.identity.key,
      name: leafName(entry.identity.key),
      kind: entry.identity.kind,
      model,
      origin: 'native',
      isCurrentCharacter: own,
      group: own ? '当前角色' : owner || '模型默认',
      owner: owner || undefined,
      sourceKey: entry.identity.key,
      description: entry.annotations.map(annotation => annotation.description).filter(Boolean).join('；'),
      source: '模型自带',
      declaration: entry.declarations[0],
    });
  }

  for (const entry of snapshot.externalFiles) {
    result.push({
      id: `file:${entry.identity.kind}:${entry.identity.reference}`,
      key: entry.identity.reference,
      name: leafName(entry.name),
      kind: entry.identity.kind,
      model,
      origin: 'external',
      isCurrentCharacter: false,
      group: '独立文件',
      description: entry.annotations?.map(annotation => annotation.description).filter(Boolean).join('；'),
      source: '仅浏览、不可应用',
      browseOnly: true,
      external: entry,
    });
  }

  return result.sort((a, b) =>
    Number(itemOriginOf(b) === 'package') - Number(itemOriginOf(a) === 'package')
    || Number(a.browseOnly ?? false) - Number(b.browseOnly ?? false)
    || Number(b.group === '当前角色') - Number(a.group === '当前角色')
    || Number(a.group === PUBLIC_ROLE_GROUP) - Number(b.group === PUBLIC_ROLE_GROUP)
    || a.group.localeCompare(b.group)
    || resourceNameCollator.compare(a.name, b.name));
}

function searchTargetText(item: PerformanceItem): string {
  const variant = performanceVariantName(item.name);
  const intent = performanceIntentLabel(item.name) ?? '';
  return `${item.name} ${item.key} ${item.sourceKey ?? ''} ${item.description ?? ''} ${item.owner ?? ''} ${item.group} ${item.packageName ?? ''} ${item.source} ${variant} ${intent}`.toLocaleLowerCase();
}

/**
 * Search across all selectable items, deduplicating identical package vs model-native
 * resources (preferring curated/described package entries) and grouping into lightweight dividers.
 */
export function searchPerformanceItems(
  items: readonly PerformanceItem[],
  rawQuery: string,
  selectedValue?: string,
): PerformanceSearchGroup[] {
  const tokens = rawQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const explicitlyNative = tokens.some(token => token.includes('模型自带') || token === 'native');

  const matched = items.filter(item => {
    const target = searchTargetText(item);
    return tokens.every(token => target.includes(token));
  });

  // Deduplicate package entries that represent the same logical (kind, owner, sourceKey),
  // preferring described entries first (and retaining active selectedValue).
  const dedupedPackages: PerformanceItem[] = [];
  const seenPackageLogical = new Map<string, number>();
  const coveredSourceKeys = new Set<string>();

  for (const item of matched) {
    if (itemOriginOf(item) !== 'package') continue;
    const sourceKey = item.sourceKey ?? item.key;
    const logicalKey = JSON.stringify([item.kind, item.owner ?? '', sourceKey]);
    const existingIndex = seenPackageLogical.get(logicalKey);
    if (existingIndex === undefined) {
      seenPackageLogical.set(logicalKey, dedupedPackages.length);
      dedupedPackages.push(item);
    } else {
      const existing = dedupedPackages[existingIndex];
      const preferNew = item.key === selectedValue
        || (existing.key !== selectedValue && Boolean(item.description?.trim()) && !existing.description?.trim());
      if (preferNew) dedupedPackages[existingIndex] = item;
    }
    // Bare sourceKeys (no '/') can collide across unrelated models; only let
    // the current character's package entry suppress a bare native entry.
    const canCoverNative = sourceKey.includes('/') || Boolean(item.isCurrentCharacter || item.group === '当前角色');
    if (canCoverNative) coveredSourceKeys.add(`${item.kind}:${sourceKey}`);
  }

  const currentPackage: PerformanceItem[] = [];
  const otherPackage: PerformanceItem[] = [];
  for (const item of dedupedPackages) {
    if (item.isCurrentCharacter || item.group === '当前角色') currentPackage.push(item);
    else otherPackage.push(item);
  }

  const native: PerformanceItem[] = [];
  for (const item of matched) {
    if (itemOriginOf(item) !== 'native') continue;
    const sourceKey = item.sourceKey ?? item.key;
    if (!explicitlyNative && item.key !== selectedValue && coveredSourceKeys.has(`${item.kind}:${sourceKey}`)) {
      continue;
    }
    native.push(item);
  }

  const sortBucket = (list: PerformanceItem[]) => list.sort((a, b) =>
    Number(b.key === selectedValue) - Number(a.key === selectedValue)
    || Number(Boolean(b.isCurrentCharacter || b.group === '当前角色')) - Number(Boolean(a.isCurrentCharacter || a.group === '当前角色'))
    || Number(Boolean(b.description?.trim())) - Number(Boolean(a.description?.trim()))
    || a.group.localeCompare(b.group)
    || resourceNameCollator.compare(a.name, b.name));

  const groups: PerformanceSearchGroup[] = [];
  if (currentPackage.length) groups.push({ id: 'current-package', label: '当前角色 · 动作包', items: sortBucket(currentPackage) });
  if (otherPackage.length) groups.push({ id: 'other-package', label: '其他角色 · 动作包', items: sortBucket(otherPackage) });
  if (native.length) groups.push({ id: 'native', label: '模型自带', items: sortBucket(native) });
  return groups;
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
