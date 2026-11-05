import type { CharacterMotionOutput } from '../../api/types/semantic-scene';
import type { PerformanceProfileProvider } from '../ai-authoring/performance/PerformanceProfileProvider';
import type { PerformanceProfileDiagnostic } from '../ai-authoring/performance/PerformanceProfileTypes';
import type { IFileAccess } from '../io/IFileAccess';
import { Live2DPerformanceSourceReader } from './Live2DPerformanceSourceReader';
import type { Live2DPerformanceIdentity, Live2DPerformanceReadResult, Live2DPerformanceSource } from './Live2DPerformanceSources';
import type { PerformanceSceneContext, PerformanceSceneLocator, PerformanceSceneResolution } from './PerformanceSceneContext';

export interface PerformanceCatalogAnnotation {
  readonly characterId: string;
  readonly profileId: string;
  readonly templateId?: string;
  readonly description?: string;
}

export interface PerformanceCatalogEntry extends Live2DPerformanceSource {
  readonly annotations: readonly PerformanceCatalogAnnotation[];
  readonly status: 'selectable' | 'target-mismatch' | 'unsupported' | 'failed';
}

export interface PerformanceCatalogDiagnostic {
  readonly code: PerformanceProfileDiagnostic['code'] | 'profile-model-unconfigured' | 'profile-model-failed';
  readonly characterId?: string;
  readonly profileId?: string;
  readonly model?: string;
  readonly key?: string;
  readonly kind?: Live2DPerformanceIdentity['kind'];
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
}

export interface PerformanceCatalogSnapshot {
  readonly revision: string;
  readonly position: PerformanceSceneResolution;
  readonly status: 'ready' | 'unconfigured' | 'failed' | 'target-mismatch';
  readonly entries: readonly PerformanceCatalogEntry[];
  readonly reads: readonly Live2DPerformanceReadResult[];
  readonly diagnostics: readonly PerformanceCatalogDiagnostic[];
}

export type PerformanceCatalogSelection =
  | { readonly kind: 'modelEntry'; readonly identity: Live2DPerformanceIdentity }
  | { readonly kind: 'externalFile'; readonly file: string }
  | { readonly kind: 'saved'; readonly resourceKind: Live2DPerformanceIdentity['kind']; readonly key: string };

export type PerformanceSelectionResult =
  | { readonly ok: true; readonly kind: 'motion'; readonly value: Extract<CharacterMotionOutput, { kind: 'resource' }>; readonly entry: PerformanceCatalogEntry }
  | { readonly ok: true; readonly kind: 'expression'; readonly value: string; readonly entry: PerformanceCatalogEntry }
  | { readonly ok: false; readonly reason: 'unconfigured' | 'failed' | 'target-mismatch' | 'unsupported' | 'resource-not-found'; readonly revision: string };

function identityKey(identity: Live2DPerformanceIdentity): string {
  return JSON.stringify([identity.model, identity.kind, identity.key]);
}

/** Own cloned facts; freezing a read model must never freeze its input document/profile. */
function immutable<T>(value: T): T {
  const copy: T = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) return;
    Object.values(item).forEach(freeze);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}

function revisionOf(value: unknown): string {
  const json = JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < json.length; i++) hash = Math.imul(hash ^ json.charCodeAt(i), 16777619);
  return `performance:${(hash >>> 0).toString(16)}:${json.length}`;
}

/** Derived, non-playing read model. Every query reads fresh; failures are never cached. */
export class Live2DPerformanceCatalog {
  constructor(
    private readonly fileAccess: Pick<IFileAccess, 'readFile' | 'stat'>,
    private readonly resolveForRead: (reference: string) => Promise<string>,
  ) {}

  async query(input: PerformanceCatalogQuery): Promise<PerformanceCatalogSnapshot> {
    const position = input.context.resolve(input.locator);
    const activeModel = position.ok ? position.value.model : undefined;
    const characters = input.context.document.meta.characters ?? [];
    const diagnostics: PerformanceCatalogDiagnostic[] = [];
    const versions: { path: string; content: string; mtimeMs?: number; sizeBytes?: number }[] = [];
    const reader = new Live2DPerformanceSourceReader({
      readFile: async (path) => {
        const file = await this.fileAccess.readFile(path);
        const stat = await this.fileAccess.stat?.(path).catch(() => null);
        versions.push({ path, content: revisionOf(file.data), mtimeMs: stat?.mtimeMs, sizeBytes: stat?.sizeBytes });
        return file;
      },
    }, this.resolveForRead);
    const pending = new Map<string, Promise<Live2DPerformanceReadResult>>();
    const read = (model: string) => {
      let result = pending.get(model);
      if (!result) {
        result = reader.read(model, { includeFileMetadata: input.includeFileMetadata });
        pending.set(model, result);
      }
      return result;
    };
    const activeRead = activeModel ? await read(activeModel) : undefined;
    const annotations = new Map<string, PerformanceCatalogAnnotation[]>();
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
    const displayedReads = input.purpose === 'browse'
      ? await Promise.all([...new Set([...(input.models ?? []), ...characters.flatMap((character) => character.model ? [character.model] : []), ...(activeModel ? [activeModel] : [])])].map(read))
      : activeRead ? [activeRead] : [];
    const entries: PerformanceCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const result of displayedReads) {
      for (const resource of result.entries) {
        if (input.kind && resource.identity.kind !== input.kind) continue;
        const id = identityKey(resource.identity);
        if (seen.has(id)) continue;
        seen.add(id);
        const applicable = activeRead?.entries.find((entry) => identityKey(entry.identity) === id);
        const primary = applicable?.modelSource.composition.every((member) => member.slot === 'modelRelativePath');
        entries.push({ ...resource, annotations: annotations.get(id) ?? [], status:
          result.status === 'failed' ? 'failed' : !applicable ? 'target-mismatch'
            : !primary || !resource.identity.key.trim() ? 'unsupported' : 'selectable' });
      }
    }
    const reads = await Promise.all(pending.values());
    const status = !position.ok ? 'target-mismatch' : activeRead?.status ?? 'unconfigured';
    // Each entry shares its model declaration. Hash each file once instead of
    // serializing the full model again for every Motion/Expression it declares.
    const readRevisions = reads.map(result => [result.status, result.model, result.diagnostics,
      result.models.map(model => [model.model, model.resolvedPath, model.composition]),
      result.entries.map(entry => entry.identity)]);
    return immutable({
      status, position, entries, reads, diagnostics,
      revision: revisionOf([input.sourceRevision, input.locator, input.context.bindingRevision, input.purpose, input.kind,
        input.profileProvider?.version, input.profileProvider?.listProfiles(), matches, readRevisions,
        versions.sort((left, right) => left.path.localeCompare(right.path))]),
    });
  }

  resolveSelection(snapshot: PerformanceCatalogSnapshot, selection: PerformanceCatalogSelection): PerformanceSelectionResult {
    const failure = (reason: Extract<PerformanceSelectionResult, { ok: false }>['reason']): PerformanceSelectionResult =>
      ({ ok: false, reason, revision: snapshot.revision });
    if (snapshot.status !== 'ready') return failure(snapshot.status);
    if (selection.kind === 'externalFile') return failure('unsupported');
    const candidates = snapshot.entries.filter((entry) => selection.kind === 'modelEntry'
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
