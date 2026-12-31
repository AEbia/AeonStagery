import { roleBindingKey } from './RolePerformance';
import { PerformancePackageResolutionError, type PerformancePackageService, type PerformancePackageCapability, type PerformancePackageReadSession } from './PerformancePackageService';

export type PerformanceCatalogPackageEntry = PerformancePackageCapability;
import type { PerformanceAnnotation, PerformanceAnnotationSource } from './PerformanceAnnotations';
import type { CharacterMotionOutput } from '../../api/types/semantic-scene';
import type { PerformanceProfileProvider } from '../ai-authoring/performance/PerformanceProfileProvider';
import type { PerformanceProfileDiagnostic } from '../ai-authoring/performance/PerformanceProfileTypes';
import type { ExternalPerformanceCatalogEntry, ExternalPerformanceDiscoveryResult } from './ExternalPerformanceFiles';
import type { IFileAccess } from '../io/IFileAccess';
import { Live2DPerformanceSourceReader } from './Live2DPerformanceSourceReader';
import type { Live2DPerformanceIdentity, Live2DPerformanceReadResult, Live2DPerformanceSource } from './Live2DPerformanceSources';
import type { PerformanceSceneContext, PerformanceSceneLocator, PerformanceSceneResolution } from './PerformanceSceneContext';

export interface PerformanceCatalogAnnotation {
  readonly characterId: string;
  readonly profileId: string;
  readonly templateId?: string;
  readonly description?: string;
  readonly annotationId?: string;
  readonly scope?: 'project' | 'template';
  readonly namespace?: string;
  readonly resourceNamespace?: string;
}

export interface PerformanceCatalogEntry extends Live2DPerformanceSource {
  readonly annotations: readonly PerformanceCatalogAnnotation[];
  readonly status: 'selectable' | 'target-mismatch' | 'unsupported' | 'failed';
}

export interface PerformanceCatalogDiagnostic {
  readonly code: PerformanceProfileDiagnostic['code'] | 'profile-model-unconfigured' | 'profile-model-failed' | 'annotation-conflict' | 'annotation-unresolved' | 'role-binding-unresolved';
  readonly characterId?: string;
  readonly profileId?: string;
  readonly model?: string;
  readonly key?: string;
  readonly kind?: Live2DPerformanceIdentity['kind'];
  readonly annotations?: readonly PerformanceCatalogAnnotation[];
  readonly message: string;
}

export interface PerformanceCatalogQuery {
  readonly context: PerformanceSceneContext;
  readonly locator: PerformanceSceneLocator;
  readonly purpose?: 'apply' | 'browse';
  readonly models?: readonly string[];
  readonly kind?: Live2DPerformanceIdentity['kind'];
  readonly profileProvider?: PerformanceProfileProvider | null;
  /** Project/mount bindings and enabled template order, even when no profile matches. */
  readonly sourceRevision?: string;
  readonly includeFileMetadata?: boolean;
  /** Show independent files beside the active model without browsing other models. */
  readonly includeExternalFiles?: boolean;
  readonly annotationSources?: readonly PerformanceAnnotationSource[];
}

export interface PerformanceCatalogSnapshot {
  readonly revision: string;
  readonly position: PerformanceSceneResolution;
  readonly status: 'ready' | 'unconfigured' | 'failed' | 'target-mismatch';
  readonly entries: readonly PerformanceCatalogEntry[];
  readonly reads: readonly Live2DPerformanceReadResult[];
  readonly externalFiles: readonly ExternalPerformanceCatalogEntry[];
  readonly modelOwners?: Readonly<Record<string, string>>;
  readonly packageEntries?: readonly PerformancePackageCapability[];
  readonly unresolvedAnnotations?: readonly { readonly annotation: PerformanceAnnotation; readonly source: Omit<PerformanceAnnotationSource, 'document'>; readonly status: 'unresolved' }[];
  readonly externalDiagnostics: ExternalPerformanceDiscoveryResult['diagnostics'];
  readonly diagnostics: readonly PerformanceCatalogDiagnostic[];
}

export type PerformanceCatalogSelection =
  | { readonly kind: 'modelEntry'; readonly identity: Live2DPerformanceIdentity }
  | { readonly kind: 'externalFile'; readonly file: string }
  | { readonly kind: 'saved'; readonly resourceKind: Live2DPerformanceIdentity['kind']; readonly key: string };

export type PerformanceSelectionResult =
  | { readonly ok: true; readonly kind: 'motion'; readonly value: Extract<CharacterMotionOutput, { kind: 'resource' }>; readonly entry: PerformanceCatalogEntry | PerformancePackageCapability }
  | { readonly ok: true; readonly kind: 'expression'; readonly value: string; readonly entry: PerformanceCatalogEntry | PerformancePackageCapability }
  | { readonly ok: false; readonly reason: 'unconfigured' | 'failed' | 'target-mismatch' | 'unsupported' | 'resource-not-found'; readonly revision: string; readonly message?: string };

const EMPTY_ANNOTATIONS: readonly PerformanceCatalogAnnotation[] = Object.freeze([]);

interface FrozenEntryLookupIndex {
  readonly bySavedKey: ReadonlyMap<Live2DPerformanceIdentity['kind'], ReadonlyMap<string, readonly PerformanceCatalogEntry[]>>;
  readonly byModelIdentity: ReadonlyMap<string, readonly PerformanceCatalogEntry[]>;
}

const entryLookupCache = new WeakMap<readonly PerformanceCatalogEntry[], FrozenEntryLookupIndex>();
const packageLookupCache = new WeakMap<
  readonly PerformancePackageCapability[],
  ReadonlyMap<string, ReadonlyMap<Live2DPerformanceIdentity['kind'], ReadonlyMap<string, PerformancePackageCapability>>>
>();

function getEntryLookupIndex(entries: readonly PerformanceCatalogEntry[]): FrozenEntryLookupIndex {
  let index = entryLookupCache.get(entries);
  if (!index) {
    const bySavedKey = new Map<Live2DPerformanceIdentity['kind'], Map<string, PerformanceCatalogEntry[]>>();
    const byModelIdentity = new Map<string, PerformanceCatalogEntry[]>();
    for (const entry of entries) {
      let byKey = bySavedKey.get(entry.identity.kind);
      if (!byKey) {
        byKey = new Map();
        bySavedKey.set(entry.identity.kind, byKey);
      }
      const savedList = byKey.get(entry.identity.key);
      if (savedList) savedList.push(entry);
      else byKey.set(entry.identity.key, [entry]);

      const id = identityKey(entry.identity);
      const idList = byModelIdentity.get(id);
      if (idList) idList.push(entry);
      else byModelIdentity.set(id, [entry]);
    }
    index = { bySavedKey, byModelIdentity };
    entryLookupCache.set(entries, index);
  }
  return index;
}

function getPackageLookupIndex(
  packageEntries: readonly PerformancePackageCapability[],
): ReadonlyMap<string, ReadonlyMap<Live2DPerformanceIdentity['kind'], ReadonlyMap<string, PerformancePackageCapability>>> {
  let byModel = packageLookupCache.get(packageEntries);
  if (!byModel) {
    const built = new Map<string, Map<Live2DPerformanceIdentity['kind'], Map<string, PerformancePackageCapability>>>();
    for (const entry of packageEntries) {
      let byKind = built.get(entry.model);
      if (!byKind) {
        byKind = new Map();
        built.set(entry.model, byKind);
      }
      let byKey = byKind.get(entry.kind);
      if (!byKey) {
        byKey = new Map();
        byKind.set(entry.kind, byKey);
      }
      if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
    }
    byModel = built;
    packageLookupCache.set(packageEntries, byModel);
  }
  return byModel;
}

function identityKey(identity: Live2DPerformanceIdentity): string {
  return JSON.stringify([identity.model, identity.kind, identity.key]);
}

function annotationKey(kind: PerformanceAnnotation['kind'], resource: PerformanceAnnotation['resource']): string {
  return resource.kind === 'modelEntry'
    ? identityKey({ model: resource.model, kind, key: resource.key })
    : `external:${JSON.stringify([kind, resource.file])}`;
}

/** Iteratively deep-freeze an already-owned object graph, skipping frozen subtrees. */
function deepFreeze<T>(root: T): T {
  if (!root || typeof root !== 'object' || Object.isFrozen(root)) return root;
  const stack: object[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (Object.isFrozen(current)) continue;
    Object.freeze(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) {
        const child = current[i];
        if (child && typeof child === 'object' && !Object.isFrozen(child)) stack.push(child);
      }
    } else {
      const keys = Object.keys(current);
      for (let i = 0; i < keys.length; i++) {
        const child = (current as Record<string, unknown>)[keys[i]];
        if (child && typeof child === 'object' && !Object.isFrozen(child)) stack.push(child);
      }
    }
  }
  return root;
}

/** Own cloned facts; freezing a read model must never freeze its input document/profile. */
function immutable<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function revisionOf(value: unknown): string {
  const json = JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < json.length; i++) hash = Math.imul(hash ^ json.charCodeAt(i), 16777619);
  return `performance:${(hash >>> 0).toString(16)}:${json.length}`;
}

interface PerformanceFileVersion {
  readonly path: string;
  readonly content: string;
  readonly mtimeMs?: number;
  readonly sizeBytes?: number;
}

interface PerformanceModelRead {
  readonly result: Live2DPerformanceReadResult;
  readonly versions: readonly PerformanceFileVersion[];
  readonly readRevision: string;
}

interface CachedApplyBase {
  readonly snapshot: Omit<PerformanceCatalogSnapshot, 'position' | 'revision'>;
  readonly baseRevision: string;
}

/** Derived, non-playing read model. Independent queries and sessions read fresh. */
export class Live2DPerformanceCatalog {
  private sessionReads?: Map<string, Promise<PerformanceModelRead>>;
  private sessionPackages?: Promise<PerformancePackageReadSession>;
  private sessionApplySnapshots?: Map<string, Promise<CachedApplyBase>>;
  private sessionObjectIds?: WeakMap<object, number>;
  private nextSessionObjectId = 1;

  constructor(
    private readonly fileAccess: Pick<IFileAccess, 'readFile' | 'stat'>,
    private readonly resolveForRead: (reference: string) => Promise<string>,
    private readonly discoverExternalFiles?: (includeFileMetadata: boolean) => Promise<ExternalPerformanceDiscoveryResult>,
    private readonly performancePackages?: Pick<PerformancePackageService, 'createReadSession' | 'listForModel' | 'resolve'> & Partial<Pick<PerformancePackageService, 'fingerprintRoleBinding'>>,
  ) {}

  /** Share model facts only within one validation pass; discard the session afterwards. */
  createReadSession(): Live2DPerformanceCatalog {
    const session = new Live2DPerformanceCatalog(this.fileAccess, this.resolveForRead, this.discoverExternalFiles, this.performancePackages);
    session.sessionReads = new Map();
    session.sessionApplySnapshots = new Map();
    session.sessionObjectIds = new WeakMap();
    return session;
  }

  private sessionObjectId(value: object): number {
    const map = this.sessionObjectIds!;
    let id = map.get(value);
    if (id === undefined) {
      id = this.nextSessionObjectId++;
      map.set(value, id);
    }
    return id;
  }

  private readPackages(): Promise<PerformancePackageReadSession> | undefined {
    if (!this.performancePackages) return undefined;
    if (!this.sessionReads) return this.performancePackages.createReadSession();
    this.sessionPackages ??= this.performancePackages.createReadSession();
    return this.sessionPackages;
  }

  private async readModel(model: string, includeFileMetadata: boolean): Promise<PerformanceModelRead> {
    const versions: PerformanceFileVersion[] = [];
    const reader = new Live2DPerformanceSourceReader({
      readFile: async (path) => {
        const file = await this.fileAccess.readFile(path);
        const stat = await this.fileAccess.stat?.(path).catch(() => null);
        versions.push(Object.freeze({ path, content: revisionOf(file.data), mtimeMs: stat?.mtimeMs, sizeBytes: stat?.sizeBytes }));
        return file;
      },
    }, this.resolveForRead);
    const result = deepFreeze(await reader.read(model, { includeFileMetadata }));
    // Each entry shares its model declaration. Hash each read once instead of
    // re-serializing every Motion/Expression identity on repeated queries.
    const readRevision = revisionOf([
      result.status,
      result.model,
      result.diagnostics,
      result.models.map(item => [item.model, item.resolvedPath, item.composition]),
      result.entries.map(entry => entry.identity),
    ]);
    return { result, versions: Object.freeze(versions), readRevision };
  }

  async query(input: PerformanceCatalogQuery): Promise<PerformanceCatalogSnapshot> {
    const position = input.context.resolve(input.locator);
    const activeModel = position.ok ? position.value.model : undefined;
    const cacheKey = this.sessionApplySnapshots && input.purpose === 'apply' && !input.includeExternalFiles
      ? JSON.stringify([
        position.ok ? position.value.characterId : null,
        activeModel ?? null,
        // The context owns an immutable scene-wide binding revision. Use
        // its session ID here so validating N events does not stringify the
        // same O(N) string N times. Public revisions still include its value.
        this.sessionObjectId(input.context),
        input.sourceRevision ?? null,
        input.kind ?? null,
        Boolean(input.includeFileMetadata),
        input.models ?? null,
        input.profileProvider ? this.sessionObjectId(input.profileProvider) : null,
        input.profileProvider?.version ?? null,
        input.annotationSources ? input.annotationSources.map(source => this.sessionObjectId(source)) : null,
      ])
      : undefined;
    let base: CachedApplyBase;
    if (cacheKey && this.sessionApplySnapshots) {
      let pendingBase = this.sessionApplySnapshots.get(cacheKey);
      if (!pendingBase) {
        pendingBase = this.buildQueryBase(input, position, activeModel).catch((error) => {
          this.sessionApplySnapshots?.delete(cacheKey);
          throw error;
        });
        this.sessionApplySnapshots.set(cacheKey, pendingBase);
      }
      base = await pendingBase;
    } else {
      base = await this.buildQueryBase(input, position, activeModel);
    }
    return Object.freeze({
      ...base.snapshot,
      position: immutable(position),
      revision: revisionOf([base.baseRevision, input.locator]),
    });
  }

  private async buildQueryBase(
    input: PerformanceCatalogQuery,
    position: PerformanceSceneResolution,
    activeModel: string | undefined,
  ): Promise<CachedApplyBase> {
    const packageSession = await this.readPackages();
    const characters = input.context.document.meta.characters ?? [];
    const diagnostics: PerformanceCatalogDiagnostic[] = [];
    const sharedReads = this.sessionReads ?? new Map<string, Promise<PerformanceModelRead>>();
    const pending = new Map<string, Promise<PerformanceModelRead>>();
    const read = (model: string): Promise<Live2DPerformanceReadResult> => {
      let entry = pending.get(model);
      if (!entry) {
        const readKey = JSON.stringify([model, input.includeFileMetadata ?? false]);
        let facts = sharedReads.get(readKey);
        if (!facts) {
          facts = this.readModel(model, input.includeFileMetadata ?? false);
          sharedReads.set(readKey, facts);
        }
        entry = facts;
        pending.set(model, entry);
      }
      return entry.then(facts => facts.result);
    };
    const activeRead = activeModel ? await read(activeModel) : undefined;
    const annotations = new Map<string, PerformanceCatalogAnnotation[]>();
    const exactSources = input.annotationSources ?? input.profileProvider?.listAnnotations?.() ?? [];
    const matches = characters.map((character) => ({
      character,
      resolution: input.profileProvider?.resolveCharacter(character),
    }));
    for (const { character, resolution } of matches) {
      if (resolution?.status === 'ambiguous') {
        diagnostics.push(resolution.diagnostic);
        continue;
      }
      if (resolution?.status !== 'matched') continue;
      const profile = resolution.profile;
      const defaultRead = character.model?.trim() ? await read(character.model) : undefined;
      if (!defaultRead || defaultRead.status !== 'ready') {
        diagnostics.push({
          code: defaultRead ? 'profile-model-failed' : 'profile-model-unconfigured',
          characterId: character.id, profileId: profile.profileId, model: character.model,
          message: defaultRead ? '表演画像的默认模型读取失败，请重试。' : '表演画像未绑定默认模型，请为角色配置模型。',
        });
        continue;
      }
      // Legacy WMDL data describes the primary model, never a submodel's same-name key.
      const primaryEntries = defaultRead.entries.filter((entry) => entry.modelSource.composition.every((member) => member.slot === 'modelRelativePath'));
      for (const kind of ['motion', 'expression'] as const) {
        for (const item of kind === 'motion' ? profile.motions : profile.expressions) {
          const resources = primaryEntries.filter((entry) => entry.identity.kind === kind && entry.identity.key === item.key);
          if (!resources.length) diagnostics.push({
            code: kind === 'motion' ? 'profile_motion_unavailable' : 'profile_expression_unavailable',
            characterId: character.id, profileId: profile.profileId, model: character.model,
            key: item.key, kind, message: `默认模型未声明画像资源：${item.key}`,
          });
          for (const resource of resources) {
            const id = identityKey(resource.identity);
            const list = annotations.get(id) ?? [];
            list.push({ characterId: character.id, profileId: profile.profileId, templateId: profile.templateId, description: item.description });
            annotations.set(id, list);
          }
        }
      }
    }
    const exact = new Map<string, PerformanceCatalogAnnotation[]>();
    const exactResources = new Map<string, PerformanceAnnotation>();
    for (const source of exactSources) {
      for (const annotation of source.document.annotations) {
        const resource = annotation.resource;
        if (resource.kind === 'modelEntry') {
          const result = await read(resource.model);
          const present = result.entries.some(entry => entry.identity.kind === annotation.kind && entry.identity.key === resource.key && entry.identity.model === resource.model);
          if (input.purpose !== 'browse' && (!present || result.status !== 'ready')) diagnostics.push({ code: 'annotation-unresolved', model: resource.model, key: resource.key, kind: annotation.kind,
            message: `资源说明保留为草稿，资源尚未解析：${resource.model} · ${resource.key}` });
        }
        const id = annotationKey(annotation.kind, resource);
        exactResources.set(id, annotation);
        const list = exact.get(id) ?? [];
        list.push({ characterId: '', profileId: source.document.id, annotationId: annotation.id, templateId: source.templateId,
          scope: source.scope, namespace: source.namespace, resourceNamespace: annotation.resourceNamespace, description: annotation.description });
        exact.set(id, list);
      }
    }
    for (const [id, candidates] of exact) {
      const winning = candidates.some(item => item.scope === 'project') ? candidates.filter(item => item.scope === 'project') : candidates;
      if (new Set(winning.map(item => item.description)).size > 1) {
        const annotation = exactResources.get(id)!;
        const resource = annotation.resource;
        diagnostics.push({ code: 'annotation-conflict', kind: annotation.kind,
          ...(resource.kind === 'modelEntry' ? { model: resource.model, key: resource.key } : { key: resource.file }),
          annotations: winning, message: `同级资源说明冲突：${id}` });
        annotations.set(id, []);
      } else annotations.set(id, winning);
    }
    const rolePerformances = (packageSession?.state.rolePerformances ?? []).filter(item => input.purpose !== 'browse' && position.ok && item.characterId === position.value.characterId);
    const staleRoles = new Set<string>();
    for (const performance of rolePerformances) {
      const binding = performance.bindings.find(item => item.model === activeModel);
      if (!binding) {
        diagnostics.push({ code: 'role-binding-unresolved', characterId: performance.characterId, model: activeModel, kind: performance.kind, key: performance.id, message: `「${performance.name}」尚未对应当前模型的资源。` });
        continue;
      }
      if (binding.fingerprint && packageSession && this.performancePackages?.fingerprintRoleBinding) {
        const current = await this.performancePackages.fingerprintRoleBinding(binding, performance.kind, packageSession).catch(() => undefined);
        if (current !== binding.fingerprint) {
          staleRoles.add(performance.id);
          diagnostics.push({ code: 'role-binding-unresolved', characterId: performance.characterId, model: activeModel, kind: performance.kind, key: performance.id, message: `「${performance.name}」的资源内容已变化，请预览后重新确认对应。` });
          continue;
        }
      }
      if (binding.resource.kind !== 'native') continue;
      const id = identityKey({ model: binding.model, kind: performance.kind, key: binding.resource.key });
      if (!activeRead?.entries.some(entry => identityKey(entry.identity) === id)) {
        diagnostics.push({ code: 'role-binding-unresolved', characterId: performance.characterId, model: activeModel, kind: performance.kind, key: binding.resource.key, message: `「${performance.name}」对应的资源已缺失，请重新对应。` });
        continue;
      }
      annotations.set(id, [{ characterId: performance.characterId, profileId: performance.id, scope: 'project', description: `${performance.name}：${performance.description}` }]);
    }
    const displayedReads = input.purpose === 'browse'
      ? await Promise.all([...new Set([...(input.models ?? []), ...characters.flatMap((character) => character.model ? [character.model] : []), ...(activeModel ? [activeModel] : []), ...exactSources.flatMap(source => source.document.annotations.flatMap(annotation => annotation.resource.kind === 'modelEntry' ? [annotation.resource.model] : []))])].map(read))
      : activeRead ? [activeRead] : [];
    const activeEntries = new Map<string, Live2DPerformanceSource>();
    for (const entry of activeRead?.entries ?? []) {
      const id = identityKey(entry.identity);
      // Preserve the first occurrence, including a primary model repeated as a submodel.
      if (!activeEntries.has(id)) activeEntries.set(id, entry);
    }
    const frozenAnnotations = new Map<string, readonly PerformanceCatalogAnnotation[]>();
    const annotationsFor = (id: string): readonly PerformanceCatalogAnnotation[] => {
      let frozen = frozenAnnotations.get(id);
      if (!frozen) {
        const list = annotations.get(id);
        frozen = list?.length ? immutable(list) : EMPTY_ANNOTATIONS;
        frozenAnnotations.set(id, frozen);
      }
      return frozen;
    };
    const entries: PerformanceCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const result of displayedReads) {
      for (const resource of result.entries) {
        if (input.kind && resource.identity.kind !== input.kind) continue;
        const id = identityKey(resource.identity);
        if (seen.has(id)) continue;
        seen.add(id);
        const applicable = activeEntries.get(id);
        const primary = applicable?.modelSource.composition.every((member) => member.slot === 'modelRelativePath');
        entries.push(Object.freeze({
          ...resource,
          annotations: annotationsFor(id),
          status: result.status === 'failed' ? 'failed' : !applicable ? 'target-mismatch'
            : !primary || !resource.identity.key.trim() ? 'unsupported' : 'selectable',
        }));
      }
    }
    const external = (input.purpose === 'browse' || input.includeExternalFiles) && this.discoverExternalFiles
      ? await this.discoverExternalFiles(input.includeFileMetadata ?? false) : { entries: [], diagnostics: [] };
    const externalFiles = external.entries.filter(entry => !input.kind || entry.identity.kind === input.kind).map(entry => ({
      ...entry, annotations: annotations.get(annotationKey(entry.identity.kind, { kind: 'externalFile', file: entry.identity.reference })) ?? [],
    }));
    const unresolvedAnnotations = exactSources.flatMap(source => source.document.annotations.flatMap(annotation => {
      const resource = annotation.resource;
      const resolved = resource.kind === 'modelEntry'
        ? entries.some(entry => entry.identity.model === resource.model && entry.identity.key === resource.key && entry.identity.kind === annotation.kind && entry.status !== 'failed')
        : externalFiles.some(entry => entry.identity.reference === resource.file && entry.identity.kind === annotation.kind && entry.status !== 'failed');
      if (resolved) return [];
      // Apply-only queries do not enumerate external discovery or other models.
      if (input.purpose !== 'browse') return [];
      diagnostics.push({ code: 'annotation-unresolved', kind: annotation.kind,
        message: `资源说明保留为草稿，资源尚未解析：${resource.kind === 'modelEntry' ? `${resource.model} · ${resource.key}` : resource.file}` });
      return [{ annotation, source: { scope: source.scope, templateId: source.templateId, namespace: source.namespace }, status: 'unresolved' as const }];
    }));
    const packageEntries: PerformancePackageCapability[] = [];
    if (packageSession && this.performancePackages && (packageSession.manifests.length || Object.keys(packageSession.state.modelOwners).length)) {
      for (const result of displayedReads) {
        if (result.status !== 'ready') continue;
        const model = result.model;
        const owner = packageSession.state.modelOwners[model];
        const primary = result.entries.filter(entry => entry.modelSource.composition.every(member => member.slot === 'modelRelativePath'));
        const modelShortNames = new Map<string, typeof primary>();
        const originalKeys = new Set(primary.map(entry => `${entry.identity.kind}:${entry.identity.key}`));
        for (const entry of primary) {
          if (input.kind && entry.identity.kind !== input.kind) continue;
          const split = entry.identity.key.lastIndexOf('/');
          const entryOwner = split < 0 ? undefined : entry.identity.key.slice(0, split);
          if (entryOwner !== undefined && entryOwner !== owner) continue;
          const id = `${entry.identity.kind}:${entry.identity.key.slice(split + 1)}`;
          const grouped = modelShortNames.get(id) ?? [];
          grouped.push(entry);
          modelShortNames.set(id, grouped);
        }
        for (const [id, items] of modelShortNames) {
          if (originalKeys.has(id)) continue;
          const owned = items.filter(entry => entry.identity.key.slice(0, entry.identity.key.lastIndexOf('/')) === owner);
          const preferred = owned.length ? owned : items;
          if (preferred.length !== 1) continue;
          const entry = preferred[0];
          const key = entry.identity.key.split('/').at(-1)!;
          const annotation = annotations.get(identityKey(entry.identity))?.[0];
          packageEntries.push({ kind: entry.identity.kind, key, sourceKey: entry.identity.key, model, namespace: '', description: annotation?.description });
        }
        const family = result.models.find(item => item.composition.every(member => member.slot === 'modelRelativePath') && item.runtimeFamily !== 'wmdl')?.runtimeFamily;
        const candidates = await this.performancePackages.listForModel(model, packageSession);
        for (const candidate of candidates) {
          if (input.kind && candidate.kind !== input.kind) continue;
          if (!candidate.key.includes('@') && (originalKeys.has(`${candidate.kind}:${candidate.key}`) || modelShortNames.has(`${candidate.kind}:${candidate.key}`))) continue;
          if (candidate.runtimeFamily === family && candidate.parameterIds?.length) packageEntries.push(candidate);
        }
      }
    }
    if (packageSession) for (const performance of rolePerformances) {
      const binding = performance.bindings.find(item => item.model === activeModel);
      if (binding?.resource.kind !== 'package' || staleRoles.has(performance.id)) continue;
      const key = roleBindingKey(binding, packageSession);
      const candidate = packageEntries.find(entry => entry.model === activeModel && entry.kind === performance.kind && entry.key === key);
      if (!candidate) {
        diagnostics.push({ code: 'role-binding-unresolved', characterId: performance.characterId, model: activeModel, kind: performance.kind, key: performance.id, message: `「${performance.name}」的动作包资源未采用或与当前模型格式不兼容。` });
      } else {
        for (let index = 0; index < packageEntries.length; index++) {
          const entry = packageEntries[index];
          if (entry.model === candidate.model && entry.namespace === candidate.namespace && entry.sourceKey === candidate.sourceKey && entry.kind === candidate.kind && entry.owner === candidate.owner) {
            packageEntries[index] = { ...entry, description: `${performance.name}：${performance.description}` };
          }
        }
      }
    }
    const completedReads = await Promise.all(pending.values());
    const reads = Object.freeze(completedReads.map(item => item.result));
    const readRevisions = completedReads.map(item => item.readRevision);
    const versions = completedReads.flatMap(item => item.versions).sort((left, right) => left.path.localeCompare(right.path));
    const status = !position.ok ? 'target-mismatch' : activeRead?.status ?? 'unconfigured';
    const baseRevision = revisionOf([
      input.sourceRevision, input.context.bindingRevision, input.purpose, input.kind,
      external, packageSession?.state, packageSession?.manifests, input.models,
      input.profileProvider?.version, input.profileProvider?.listProfiles(), exactSources, matches, readRevisions,
      versions,
    ]);
    // Read results and entry declarations are already owned and deep-frozen in readModel();
    // clone and freeze only caller-derived or mutable fields so large models avoid structuredClone.
    const snapshot: Omit<PerformanceCatalogSnapshot, 'position' | 'revision'> = Object.freeze({
      status,
      entries: Object.freeze(entries),
      reads,
      diagnostics: immutable(diagnostics),
      externalFiles: immutable(externalFiles),
      modelOwners: immutable(packageSession?.state.modelOwners),
      ...(packageEntries.length ? { packageEntries: immutable(packageEntries) } : {}),
      unresolvedAnnotations: immutable(unresolvedAnnotations),
      externalDiagnostics: immutable(external.diagnostics),
    });
    return { snapshot, baseRevision };
  }

  /** Validate an authored qualifier on demand without enumerating every spelling. */
  async resolveAuthoredSelection(snapshot: PerformanceCatalogSnapshot, selection: PerformanceCatalogSelection): Promise<PerformanceSelectionResult> {
    const listed = this.resolveSelection(snapshot, selection);
    if (listed.ok || listed.reason !== 'resource-not-found' || selection.kind !== 'saved' || !this.performancePackages || !snapshot.position.ok || !snapshot.position.value.model) return listed;
    const session = (await this.readPackages())!;
    if (!session.manifests.length && !Object.keys(session.state.modelOwners).length) return listed;
    const model = snapshot.position.value.model;
    if (session.models instanceof Map && !session.models.has(model)) {
      const existing = this.sessionReads?.get(JSON.stringify([model, false]))?.then(facts => facts.result)
        ?? (() => {
          const match = snapshot.reads.find(read => read.model === model);
          return match ? Promise.resolve(match) : undefined;
        })();
      if (existing) session.models.set(model, existing);
    }
    try {
      const selected = await this.performancePackages.resolve(model, selection.resourceKind, selection.key, session);
      if (selected.external && !selected.file.parameterIds.length) return { ok: false, reason: 'unsupported', revision: snapshot.revision };
      const entry: PerformancePackageCapability = {
        kind: selected.kind, key: selected.key, sourceKey: selected.sourceKey, model: selected.model,
        namespace: selected.namespace ?? '',
        ...(selected.packageName ? { packageName: selected.packageName } : {}),
        description: selected.description,
      };
      return entry.kind === 'motion'
        ? { ok: true, kind: 'motion', value: { kind: 'resource', key: selection.key }, entry }
        : { ok: true, kind: 'expression', value: selection.key, entry };
    } catch (error) {
      if (error instanceof PerformancePackageResolutionError) {
        const reason = error.code === 'incompatible' ? 'unsupported'
          : error.code === 'model-unavailable' || error.code === 'stale-session' ? 'failed'
            : 'resource-not-found';
        return { ok: false, reason, revision: snapshot.revision, ...(reason === 'failed' ? { message: error.message } : {}) };
      }
      return {
        ok: false,
        reason: 'failed',
        revision: snapshot.revision,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  resolveSelection(snapshot: PerformanceCatalogSnapshot, selection: PerformanceCatalogSelection): PerformanceSelectionResult {
    const failure = (reason: Extract<PerformanceSelectionResult, { ok: false }>['reason']): PerformanceSelectionResult =>
      ({ ok: false, reason, revision: snapshot.revision });
    if (selection.kind === 'externalFile') return failure('unsupported');
    if (snapshot.status !== 'ready') return failure(snapshot.status);
    if (selection.kind === 'saved' && snapshot.packageEntries?.length && snapshot.position.ok && snapshot.position.value.model) {
      const activeModel = snapshot.position.value.model;
      const entry = Object.isFrozen(snapshot.packageEntries)
        ? getPackageLookupIndex(snapshot.packageEntries)
          .get(activeModel)
          ?.get(selection.resourceKind)
          ?.get(selection.key)
        : snapshot.packageEntries.find(item => item.kind === selection.resourceKind && item.key === selection.key && item.model === activeModel);
      if (entry) return entry.kind === 'motion'
        ? { ok: true, kind: 'motion', value: { kind: 'resource', key: entry.key }, entry }
        : { ok: true, kind: 'expression', value: entry.key, entry };
    }

    const candidates = Object.isFrozen(snapshot.entries)
      ? (selection.kind === 'modelEntry'
        ? getEntryLookupIndex(snapshot.entries).byModelIdentity.get(identityKey(selection.identity))
        : getEntryLookupIndex(snapshot.entries).bySavedKey.get(selection.resourceKind)?.get(selection.key)) ?? []
      : snapshot.entries.filter((entry) => selection.kind === 'modelEntry'
        ? identityKey(entry.identity) === identityKey(selection.identity)
        : entry.identity.kind === selection.resourceKind && entry.identity.key === selection.key);
    const entry = candidates.find((candidate) => candidate.status === 'selectable');
    if (!entry) {
      const status = candidates[0]?.status;
      return failure(status && status !== 'selectable' ? status : 'resource-not-found');
    }
    return entry.identity.kind === 'motion'
      ? { ok: true, kind: 'motion', value: { kind: 'resource', key: entry.identity.key }, entry }
      : { ok: true, kind: 'expression', value: entry.identity.key, entry };
  }
}
