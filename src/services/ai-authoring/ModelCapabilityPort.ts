import type { CurrentSceneDocument } from '../../api/types/semantic-scene';
import type { Live2DPerformanceCatalog, PerformanceCatalogQuery, PerformanceCatalogSelection, PerformanceSelectionResult } from '../live2d/Live2DPerformanceCatalog';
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
}

/** Only the fixed-context adapter may consume the V1 character-key contract. */
export type EnhancementModelCapabilityPort = ModelCapabilityPort | FixedModelCapabilityPort;

type CatalogQueryOptions = Pick<PerformanceCatalogQuery, 'profileProvider' | 'sourceRevision'>;

export function createModelCapabilityPort(
  catalog: Pick<Live2DPerformanceCatalog, 'query' | 'resolveSelection'> & Partial<Pick<Live2DPerformanceCatalog, 'resolveAuthoredSelection'>>,
  options: () => CatalogQueryOptions = () => ({}),
): ModelCapabilityPort {
  const query = ({ document, locator }: ModelCapabilityQuery) => catalog.query({
    ...options(), context: new PerformanceSceneContext(document), locator, purpose: 'apply',
  });
  return {
    async queryAt(input) {
      const snapshot = await query(input);
      const characterId = snapshot.position.ok ? snapshot.position.value.characterId : undefined;
      const resources = (kind: 'motion' | 'expression'): ScopedPerformanceResource[] => snapshot.entries
        .filter(entry => entry.status === 'selectable' && entry.identity.kind === kind)
        .map(entry => {
          const description = entry.annotations.find(annotation => annotation.annotationId || annotation.characterId === characterId)?.description;
          return { key: entry.identity.key, ...(description ? { description } : {}) };
        }).concat((snapshot.packageEntries ?? []).filter(entry => entry.kind === kind).map(entry => ({ key: entry.key, ...(entry.description ? { description: entry.description } : {}) })));
      return {
        revision: snapshot.revision, position: snapshot.position, status: snapshot.status,
        motions: resources('motion'), expressions: resources('expression'),
        diagnostics: [...snapshot.diagnostics, ...snapshot.reads.flatMap(read => read.diagnostics.map(item => ({ code: `performance_source_${item.stage}_failed`, message: item.message })))],
      };
    },
    async resolveSelectionAt(input) {
      const snapshot = await query(input);
      const result = catalog.resolveAuthoredSelection
        ? await catalog.resolveAuthoredSelection(snapshot, input.selection)
        : catalog.resolveSelection(snapshot, input.selection);
      if (!result.ok && result.reason === 'failed') return {
        ...result,
        message: snapshot.reads.flatMap(read => read.diagnostics.map(item => item.message)).join('; '),
      };
      return result;
    },
  };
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
