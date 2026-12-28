import type { SceneMeta } from '../../api/types/scene-common';
import type { DialogueCompanion, SceneStatement } from '../../api/types/semantic-scene';
import { sceneStatementDefinitionRegistry } from './SceneStatementDefinitionRegistry';
import type { AssetReferenceField } from './SceneStatementDefinitionTypes';

interface SceneAssetSource {
  readonly meta: SceneMeta;
  readonly statements?: readonly SceneStatement[];
}

interface StatementAssetSource {
  readonly statement: SceneStatement | DialogueCompanion;
  readonly source: { readonly statementId: string; readonly companionId?: string };
}

interface ReplaceableAssetReference extends AssetReferenceField {
  replace(value: string): void;
}

export type SceneAssetReference =
  | (ReplaceableAssetReference & { readonly scope: 'metadata' })
  | (ReplaceableAssetReference & StatementAssetSource & { readonly scope: 'statement' });

/**
 * Visits metadata, then each root statement and its companions in source order.
 * Values are captured when visited; replace writes only that field in the supplied
 * source. Callers that need a detached document retain ownership of cloning it.
 */
export function* iterateSceneAssetReferences(source: SceneAssetSource): IterableIterator<SceneAssetReference> {
  yield* iterateMetadataAssetReferences(source.meta);
  for (const origin of iterateStatementAssetSources(source.statements ?? [])) {
    for (const field of sceneStatementDefinitionRegistry.collectAssetReferences(origin.statement)) {
      yield {
        ...field,
        ...origin,
        scope: 'statement',
        replace: (value) => replaceStatementAssetReference(origin.statement, field.path, value),
      };
    }
  }
}

/** Includes declared source slots, trims paths, and deduplicates in first-use order. */
export function collectSceneAssetDependencyPaths(source: SceneAssetSource): string[] {
  const paths = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) paths.add(value.trim());
  };

  for (const reference of iterateMetadataAssetReferences(source.meta)) add(reference.value);
  for (const { statement } of iterateStatementAssetSources(source.statements ?? [])) {
    for (const field of sceneStatementDefinitionRegistry.collectAssetReferences(statement)) add(field.value);
    for (const slot of sceneStatementDefinitionRegistry.sourceAssetSlots(statement)) {
      add(readStatementAssetSlot(statement.params, slot.path));
    }
  }
  return Array.from(paths);
}

function* iterateMetadataAssetReferences(meta: SceneMeta): IterableIterator<SceneAssetReference> {
  for (const [characterIndex, character] of (meta.characters ?? []).entries()) {
    const characterPath = `meta.characters[${characterIndex}]`;
    if (character.model) {
      yield {
        scope: 'metadata',
        path: `${characterPath}.model`,
        value: character.model,
        kind: 'figure',
        resourceKind: 'live2dModel',
        replace: (value) => { character.model = value; },
      };
    }
    for (const [variantIndex, variant] of (character.variants ?? []).entries()) {
      yield {
        scope: 'metadata',
        path: `${characterPath}.variants[${variantIndex}].model`,
        value: variant.model,
        kind: 'figure',
        resourceKind: 'live2dModel',
        replace: (value) => { variant.model = value; },
      };
    }
  }
}

function* iterateStatementAssetSources(statements: readonly SceneStatement[]): IterableIterator<StatementAssetSource> {
  for (const statement of statements) {
    yield { statement, source: { statementId: statement.id } };
    for (const companion of statement.companions ?? []) {
      yield { statement: companion, source: { statementId: statement.id, companionId: companion.id } };
    }
  }
}

function readStatementAssetSlot(params: unknown, path: string): unknown {
  if (!path.startsWith('params.')) return undefined;
  let cursor: unknown = params;
  for (const segment of path.slice('params.'.length).split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function replaceStatementAssetReference(
  statement: SceneStatement | DialogueCompanion,
  path: string,
  value: string,
): void {
  const dotPath = path.replace(/^params\./, '');
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) throw new Error('Expected semantic asset reference path');
  let target = statement.params as unknown as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) {
    const nested = target[part];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) {
      throw new Error(`Cannot set nested semantic asset reference path "${dotPath}"`);
    }
    target = nested as Record<string, unknown>;
  }
  target[parts[parts.length - 1]] = value;
}
