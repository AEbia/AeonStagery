import type { CurrentSceneDocument } from '../../api/types/semantic-scene';
import type { Live2DPerformanceCatalog, PerformanceCatalogQuery, PerformanceCatalogSelection, PerformanceCatalogSnapshot, PerformanceSelectionResult } from '../live2d/Live2DPerformanceCatalog';
import type { PerformancePackageCapability } from '../live2d/PerformancePackageService';
import { PerformanceSceneContext, type PerformanceSceneLocator, type PerformanceSceneResolution } from '../live2d/PerformanceSceneContext';

/** Transitional hosts must pin every character to its default model. */
export interface FixedModelCapabilityPort {
  readonly motionsForCharacter: (characterId: string) => readonly string[];
  readonly expressionsForCharacter: (characterId: string) => readonly string[];
  readonly hasModelConfigured: (characterId: string) => boolean;
  readonly capabilitiesReadyForCharacter?: (characterId: string) => boolean;
  readonly capabilityErrorForCharacter?: (characterId: string) => string | undefined;
}

export interface ModelCapabilityQuery {
  readonly document: CurrentSceneDocument;
  readonly locator: PerformanceSceneLocator;
}

export interface ScopedPerformanceResource {
  readonly key: string;
  readonly description?: string;
  readonly source?: 'package' | 'native';
  readonly owner?: string;
  readonly packageName?: string;
}

export interface ModelCapabilitiesAtPosition {
  readonly revision: string;
  readonly position: PerformanceSceneResolution;
  readonly status: 'ready' | 'unconfigured' | 'failed' | 'target-mismatch' | 'unsupported';
  readonly motions: readonly ScopedPerformanceResource[];
  readonly expressions: readonly ScopedPerformanceResource[];
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
}

export interface PerformanceSelectionAtPosition extends ModelCapabilityQuery {
  readonly selection: PerformanceCatalogSelection;
}

export type ModelCapabilitySelectionResult =
  | { readonly ok: true }
  | (Extract<PerformanceSelectionResult, { ok: false }> & { readonly message?: string });

export interface ModelCapabilityPort {
  readonly queryAt: (input: ModelCapabilityQuery) => Promise<ModelCapabilitiesAtPosition>;
  readonly resolveSelectionAt: (input: PerformanceSelectionAtPosition) => Promise<ModelCapabilitySelectionResult>;
  /** Share read facts only within one validation/build pass; discard afterwards. */
  readonly createReadSession?: () => ModelCapabilityPort;
}

/** Only the fixed-context adapter may consume the V1 character-key contract. */
export type EnhancementModelCapabilityPort = ModelCapabilityPort | FixedModelCapabilityPort;

type CatalogQueryOptions = Pick<PerformanceCatalogQuery, 'profileProvider' | 'sourceRevision'>;

function leafSegment(value: string): string {
  const slash = value.lastIndexOf('/');
  return slash < 0 ? value : value.slice(slash + 1);
}

export function ownerMatchesTarget(entryOwner: string | undefined, targetOwner: string): boolean {
  if (!entryOwner) return false;
  if (entryOwner === targetOwner) return true;
  if (!targetOwner.includes('/') && leafSegment(entryOwner) === targetOwner) return true;
  if (!entryOwner.includes('/') && entryOwner === leafSegment(targetOwner)) return true;
  return false;
}

export function matchPackageOwnerForCharacter(
  model: string,
  owners: readonly string[],
  explicitOwner: string | undefined,
  characterName: string | undefined,
  characterId: string | undefined,
): string | undefined {
  if (explicitOwner) return explicitOwner;
  if (!owners.length) return undefined;
  for (const token of [characterName, characterId]) {
    const normalized = token?.trim().toLocaleLowerCase();
    if (!normalized) continue;
    const exact = owners.filter(owner => owner.toLocaleLowerCase() === normalized);
    if (exact.length === 1) return exact[0];
    const leaves = owners.filter(owner => leafSegment(owner).toLocaleLowerCase() === normalized);
    if (leaves.length === 1) return leaves[0];
  }
  let path = model;
  try { path = decodeURI(path); } catch { /* Keep literal percent signs. */ }
  path = `/${path.replace(/\\/g, '/').toLocaleLowerCase()}`;
  const exactPath = owners.filter(owner => path.includes(`/${owner.toLocaleLowerCase()}/`)).sort((a, b) => b.length - a.length);
  if (exactPath.length) return exactPath[0];
  const leafPath = owners.filter(owner => path.includes(`/${leafSegment(owner).toLocaleLowerCase()}/`));
  return leafPath.length === 1 ? leafPath[0] : undefined;
}

/** Whether a package entry covers the same logical resource as a model-native key. */
export function packageEntryCoversNativeKey(
  entry: Pick<PerformancePackageCapability, 'sourceKey' | 'owner'>,
  nativeKey: string,
  matchedOwner: string | undefined,
): boolean {
  if (entry.sourceKey !== nativeKey) return false;
  if (nativeKey.includes('/')) return true;
  return matchedOwner !== undefined && ownerMatchesTarget(entry.owner, matchedOwner);
}

/** Collapse duplicate qualified/unqualified package keys for the same logical resource. */
export function deduplicatePackageCapabilities(
  capabilities: readonly PerformancePackageCapability[],
): PerformancePackageCapability[] {
  const grouped = new Map<string, PerformancePackageCapability[]>();
  for (const entry of capabilities) {
    const id = JSON.stringify([entry.model, entry.namespace, entry.kind, entry.owner ?? '', entry.sourceKey]);
    const list = grouped.get(id) ?? [];
    list.push(entry);
    grouped.set(id, list);
  }
  const result: PerformancePackageCapability[] = [];
  for (const group of grouped.values()) {
    const preferred = group.find(entry => !entry.key.includes('@')) ?? group[0];
    result.push(preferred);
  }
  return result;
}

function projectScopedModelResources(
  snapshot: PerformanceCatalogSnapshot,
  kind: 'motion' | 'expression',
  characterId: string | undefined,
  characterName: string | undefined,
): ScopedPerformanceResource[] {
  const activeModel = snapshot.position.ok ? snapshot.position.value.model : undefined;
  const nativeEntries = snapshot.entries.filter(entry => entry.status === 'selectable' && entry.identity.kind === kind);
  const rawPackages = (snapshot.packageEntries ?? []).filter(entry => entry.kind === kind && (!activeModel || entry.model === activeModel));
  const allPackages = deduplicatePackageCapabilities(rawPackages.filter(entry => entry.namespace !== ''));
  const nativeShortNames = rawPackages.filter(entry => entry.namespace === '');
  const hasPackages = (snapshot.packageEntries ?? []).some(entry => entry.namespace !== '');

  const owners = [...new Set(allPackages.map(entry => entry.owner).filter((owner): owner is string => Boolean(owner)))];
  const matchedOwner = activeModel
    ? matchPackageOwnerForCharacter(activeModel, owners, snapshot.modelOwners?.[activeModel], characterName, characterId)
    : undefined;

  let scopedPackages = allPackages;
  if (allPackages.length > 0 && matchedOwner !== undefined) {
    scopedPackages = allPackages.filter(entry => entry.owner === undefined || ownerMatchesTarget(entry.owner, matchedOwner));
  }

  // Prefer described package entries first, then own-role entries before public entries.
  const orderedPackages = [...scopedPackages].sort((left, right) =>
    Number(Boolean(right.description?.trim())) - Number(Boolean(left.description?.trim()))
    || Number(Boolean(right.owner)) - Number(Boolean(left.owner)),
  );

  const packagesBySourceKey = new Map<string, PerformancePackageCapability[]>();
  for (const entry of orderedPackages) {
    const list = packagesBySourceKey.get(entry.sourceKey) ?? [];
    list.push(entry);
    packagesBySourceKey.set(entry.sourceKey, list);
  }

  const nativeShortBySourceKey = new Map<string, PerformancePackageCapability>();
  for (const entry of nativeShortNames) {
    if (!nativeShortBySourceKey.has(entry.sourceKey)) nativeShortBySourceKey.set(entry.sourceKey, entry);
  }

  const projectedPackages: ScopedPerformanceResource[] = orderedPackages.map(entry => ({
    key: entry.key,
    ...(entry.description ? { description: entry.description } : {}),
    source: 'package' as const,
    ...(entry.owner ? { owner: entry.owner } : {}),
    ...(entry.packageName ? { packageName: entry.packageName } : {}),
  }));

  const seenKeys = new Set(projectedPackages.map(entry => entry.key));
  const projectedNative: ScopedPerformanceResource[] = [];
  for (const entry of nativeEntries) {
    const nativeDescription = entry.annotations.find(annotation => annotation.annotationId || annotation.characterId === characterId)?.description;
    const coveringPackage = (packagesBySourceKey.get(entry.identity.key) ?? [])
      .find(pkg => packageEntryCoversNativeKey(pkg, entry.identity.key, matchedOwner));
    if (coveringPackage && (Boolean(coveringPackage.description?.trim()) || !nativeDescription?.trim())) continue;
    const shortNative = nativeShortBySourceKey.get(entry.identity.key);
    const key = entry.identity.key;
    const description = nativeDescription ?? (entry.annotations.length === 0 ? shortNative?.description : undefined);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    projectedNative.push({
      key,
      ...(description ? { description } : {}),
      ...(hasPackages ? { source: 'native' as const } : {}),
    });
  }

  return [...projectedPackages, ...projectedNative];
}

type ModelCapabilityCatalogPort =
  Pick<Live2DPerformanceCatalog, 'query' | 'resolveSelection'>
  & Partial<Pick<Live2DPerformanceCatalog, 'resolveAuthoredSelection'>>
  & { readonly createReadSession?: () => ModelCapabilityCatalogPort };

function buildCatalogCapabilityPort(
  catalog: ModelCapabilityCatalogPort,
  options: () => CatalogQueryOptions,
  reuseContext: boolean,
): ModelCapabilityPort {
  const contexts = reuseContext ? new WeakMap<CurrentSceneDocument, PerformanceSceneContext>() : null;
  const contextFor = (document: CurrentSceneDocument): PerformanceSceneContext => {
    if (!contexts) return new PerformanceSceneContext(document);
    let context = contexts.get(document);
    if (!context) {
      context = new PerformanceSceneContext(document);
      contexts.set(document, context);
    }
    return context;
  };
  const query = ({ document, locator }: ModelCapabilityQuery) => catalog.query({
    ...options(), context: contextFor(document), locator, purpose: 'apply',
  });
  const queryAt: ModelCapabilityPort['queryAt'] = async (input) => {
    const snapshot = await query(input);
    const characterId = snapshot.position.ok ? snapshot.position.value.characterId : undefined;
    const characterName = input.document.meta.characters?.find(character => character.id === characterId)?.name;
    return {
      revision: snapshot.revision, position: snapshot.position, status: snapshot.status,
      motions: projectScopedModelResources(snapshot, 'motion', characterId, characterName),
      expressions: projectScopedModelResources(snapshot, 'expression', characterId, characterName),
      diagnostics: [...snapshot.diagnostics, ...snapshot.reads.flatMap(read => read.diagnostics.map(item => ({ code: `performance_source_${item.stage}_failed`, message: item.message })))],
    };
  };
  const resolveSelectionAt: ModelCapabilityPort['resolveSelectionAt'] = async (input) => {
    const snapshot = await query(input);
    const result = catalog.resolveAuthoredSelection
      ? await catalog.resolveAuthoredSelection(snapshot, input.selection)
      : catalog.resolveSelection(snapshot, input.selection);
    if (!result.ok && result.reason === 'failed') return {
      ...result,
      message: result.message || snapshot.reads.flatMap(read => read.diagnostics.map(item => item.message)).join('; '),
    };
    return result;
  };
  return {
    queryAt,
    resolveSelectionAt,
    createReadSession() {
      // Preserve shallow overrides such as `{ ...port, resolveSelectionAt }`.
      if (this.queryAt !== queryAt || this.resolveSelectionAt !== resolveSelectionAt) {
        return this;
      }
      const sessionCatalog = catalog.createReadSession?.() ?? catalog;
      return buildCatalogCapabilityPort(sessionCatalog, options, true);
    },
  };
}

export function createModelCapabilityPort(
  catalog: ModelCapabilityCatalogPort,
  options: () => CatalogQueryOptions = () => ({}),
): ModelCapabilityPort {
  return buildCatalogCapabilityPort(catalog, options, false);
}

/** Never use a character-level union here: this adapter cannot follow outfits. */
export function createFixedModelCapabilityAdapter(fixed: FixedModelCapabilityPort): ModelCapabilityPort {
  const queryAt = async ({ document, locator }: ModelCapabilityQuery): Promise<ModelCapabilitiesAtPosition> => {
    const context = new PerformanceSceneContext(document);
    const position = context.resolve(locator);
    const characterId = position.ok ? position.value.characterId : '';
    const defaultModel = document.meta.characters?.find(character => character.id === characterId)?.model;
    const status = !position.ok ? 'target-mismatch'
      : position.value.model !== defaultModel ? 'unsupported'
        : !fixed.hasModelConfigured(characterId) ? 'unconfigured'
          : fixed.capabilitiesReadyForCharacter?.(characterId) === false ? 'failed' : 'ready';
    const motions = status === 'ready' ? fixed.motionsForCharacter(characterId).map(key => ({ key })) : [];
    const expressions = status === 'ready' ? fixed.expressionsForCharacter(characterId).map(key => ({ key })) : [];
    const diagnostics = status === 'failed' ? [{
      code: 'performance_resource_unavailable',
      message: fixed.capabilityErrorForCharacter?.(characterId) ?? `Model capabilities for "${characterId}" are unavailable`,
    }] : [];
    return {
      position, status, motions, expressions, diagnostics,
      revision: JSON.stringify(['fixed-model-v1', context.bindingRevision, locator, status, motions, expressions, diagnostics]),
    };
  };
  return {
    queryAt,
    async resolveSelectionAt(input) {
      const snapshot = await queryAt(input);
      if (snapshot.status !== 'ready') return {
        ok: false, reason: snapshot.status, revision: snapshot.revision, message: snapshot.diagnostics[0]?.message,
      };
      if (input.selection.kind !== 'saved') return { ok: false, reason: 'unsupported', revision: snapshot.revision };
      const selection = input.selection;
      const keys = selection.resourceKind === 'motion' ? snapshot.motions : snapshot.expressions;
      return keys.some(item => item.key === selection.key)
        ? { ok: true } : { ok: false, reason: 'resource-not-found', revision: snapshot.revision };
    },
  };
}

export function positionModelCapabilities(port: EnhancementModelCapabilityPort): ModelCapabilityPort {
  return 'queryAt' in port ? port : createFixedModelCapabilityAdapter(port);
}
