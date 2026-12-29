import type { AgentPerformancePosition, AgentSearchCharacterCapabilitiesArgs } from '../../api/types/project-agent';
import type { CurrentSceneDocument } from '../../api/types/semantic-scene';
import {
  deduplicatePackageCapabilities,
  matchPackageOwnerForCharacter,
  packageEntryCoversNativeKey,
} from '../ai-authoring/ModelCapabilityPort';
import type { PerformanceProfileProvider } from '../ai-authoring/performance';
import type { Live2DPerformanceCatalog } from '../live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext, type PerformanceSceneLocator } from '../live2d/PerformanceSceneContext';
import {
  fingerprintPerformanceCapabilityCatalog,
  type ProjectAgentPerformanceCapabilityCatalogProjection,
  type ProjectAgentPerformanceCapabilityKey,
  type ProjectAgentPerformanceCatalogResolver,
} from '../project-agent/ProjectAgentPerformanceCatalog';

type PerformanceCatalogResolverPort = Pick<Live2DPerformanceCatalog, 'query' | 'resolveSelection'>
  & { readonly createReadSession?: () => PerformanceCatalogResolverPort };

/** Non-playing Agent read model. Preserve model identities from the shared catalog. */
export function createProjectAgentPerformanceCatalogResolver(options: {
  getSceneSnapshot: () => CurrentSceneDocument | null;
  catalog: PerformanceCatalogResolverPort;
  profileProvider: PerformanceProfileProvider | null;
  sourceRevision?: () => string;
}): ProjectAgentPerformanceCatalogResolver {
  return {
    async resolve(query?: AgentSearchCharacterCapabilitiesArgs) {
      const document = options.getSceneSnapshot();
      if (!document) return { ok: false, code: 'scene_unavailable', message: 'No active scene document is available' };
      const sessionCatalog = options.catalog.createReadSession?.() ?? options.catalog;
      const context = new PerformanceSceneContext(document);
      const characters = document.meta.characters ?? [];
      const apply = query?.purpose === 'apply';
      const target = apply ? resolvePosition(document, query?.position) : undefined;
      if (target && !target.ok) return { ok: false, code: 'performance_position_unresolved', reason: target.reason, message: 'Performance query position cannot be resolved' };
      const locator = target?.ok ? target.locator : undefined;
      const position = locator ? context.resolve(locator) : undefined;
      if (position && !position.ok) return { ok: false, code: 'performance_position_unresolved', reason: position.reason, message: 'Performance query position cannot be resolved' };
      if (position?.ok && position.value.characterId !== query?.characterId) return { ok: false, code: 'performance_position_unresolved', reason: 'target-mismatch', message: 'Query character differs from the actual target at this position' };
      const entranceModelsByCharacter = new Map<string, Set<string>>();
      for (const event of context.events) {
        if (event.source.type !== 'characterPresence' || event.source.params.mode !== 'enter') continue;
        const entrance = context.resolve(event.locator);
        if (!entrance.ok || !entrance.value.model?.trim()) continue;
        const models = entranceModelsByCharacter.get(entrance.value.characterId) ?? new Set<string>();
        models.add(entrance.value.model);
        entranceModelsByCharacter.set(entrance.value.characterId, models);
      }
      const projected = await Promise.all(characters.filter(character => !query || character.id === query.characterId).map(async character => {
        const models = [character.model, ...(character.variants ?? []).map(variant => variant.model),
          ...(entranceModelsByCharacter.get(character.id) ?? [])]
          .filter((model): model is string => typeof model === 'string' && model.trim() !== '');
        const snapshot = await sessionCatalog.query({
          context, locator: locator ?? { kind: 'insert-statement', statementIndex: 0, time: 0, target: character.id },
          purpose: apply ? 'apply' : 'browse', models: apply ? undefined : models, includeFileMetadata: false, profileProvider: options.profileProvider,
          sourceRevision: options.sourceRevision?.(),
        });
        const ownedModels = new Set(snapshot.reads.filter(read => read.model && models.includes(read.model)).flatMap(read => read.entries.map(entry => entry.identity.model)));
        const hasPackages = (snapshot.packageEntries ?? []).some(entry => entry.namespace !== '');
        const resources = (kind: 'motion' | 'expression'): ProjectAgentPerformanceCapabilityKey[] => {
          const applicablePackages = (snapshot.packageEntries ?? []).filter(entry =>
            entry.kind === kind && (apply
              ? snapshot.position.ok && entry.model === snapshot.position.value.model
              : models.includes(entry.model) && (!query?.models || query.models.includes(entry.model))),
          );
          const dedupedPackages = deduplicatePackageCapabilities(applicablePackages.filter(entry => entry.namespace !== ''));
          const nativeShortNames = applicablePackages.filter(entry => entry.namespace === '');

          const orderedPackages = [...dedupedPackages].sort((left, right) =>
            Number(Boolean(right.description?.trim())) - Number(Boolean(left.description?.trim())),
          );
          const packagesByModelSourceKey = new Map<string, typeof orderedPackages>();
          for (const entry of orderedPackages) {
            const id = JSON.stringify([entry.model, entry.sourceKey]);
            const list = packagesByModelSourceKey.get(id) ?? [];
            list.push(entry);
            packagesByModelSourceKey.set(id, list);
          }
          const matchedOwnerByModel = new Map<string, string | undefined>();
          const getMatchedOwner = (model: string): string | undefined => {
            if (!matchedOwnerByModel.has(model)) {
              const owners = [...new Set(
                orderedPackages
                  .filter(entry => entry.model === model)
                  .map(entry => entry.owner)
                  .filter((owner): owner is string => Boolean(owner)),
              )];
              matchedOwnerByModel.set(
                model,
                matchPackageOwnerForCharacter(model, owners, snapshot.modelOwners?.[model], character.name, character.id),
              );
            }
            return matchedOwnerByModel.get(model);
          };
          const nativeShortByModelSourceKey = new Map<string, typeof nativeShortNames[number]>();
          for (const entry of nativeShortNames) {
            const id = JSON.stringify([entry.model, entry.sourceKey]);
            if (!nativeShortByModelSourceKey.has(id)) nativeShortByModelSourceKey.set(id, entry);
          }

          const packageResults: ProjectAgentPerformanceCapabilityKey[] = orderedPackages.map(entry => ({
            key: entry.key,
            model: entry.model,
            status: 'selectable' as const,
            source: 'package' as const,
            ...(entry.owner ? { owner: entry.owner } : {}),
            ...(entry.packageName ? { packageName: entry.packageName } : {}),
            ...(apply ? { value: kind === 'motion' ? { kind: 'resource' as const, key: entry.key } : entry.key } : {}),
            ...(entry.description ? { description: entry.description } : {}),
          }));
          const seenModelKey = new Set(packageResults.map(entry => JSON.stringify([entry.model, entry.key])));

          const nativeResults: ProjectAgentPerformanceCapabilityKey[] = snapshot.entries
            .filter(entry => entry.identity.kind === kind && (apply ? entry.status === 'selectable' : ownedModels.has(entry.identity.model)
              && (!query?.models || query.models.includes(entry.identity.model))))
            .flatMap(entry => {
              const selection = apply ? sessionCatalog.resolveSelection(snapshot, { kind: 'modelEntry', identity: entry.identity }) : undefined;
              if (apply && !selection?.ok) return [];
              const nativeDescription = entry.annotations.find(annotation => annotation.annotationId || annotation.characterId === character.id)?.description;
              const lookupId = JSON.stringify([entry.identity.model, entry.identity.key]);
              const matchedOwner = getMatchedOwner(entry.identity.model);
              const coveringPackage = (packagesByModelSourceKey.get(lookupId) ?? [])
                .find(pkg => packageEntryCoversNativeKey(pkg, entry.identity.key, matchedOwner));
              if (coveringPackage && (Boolean(coveringPackage.description?.trim()) || !nativeDescription?.trim())) return [];
              const shortNative = nativeShortByModelSourceKey.get(lookupId);
              const key = entry.identity.key;
              const description = nativeDescription ?? (entry.annotations.length === 0 ? shortNative?.description : undefined);
              const dedupKey = JSON.stringify([entry.identity.model, key]);
              if (seenModelKey.has(dedupKey)) return [];
              seenModelKey.add(dedupKey);
              const value = apply && selection?.ok ? selection.value : undefined;
              return [{
                key,
                model: entry.identity.model,
                status: entry.status,
                ...(hasPackages ? { source: 'native' as const } : {}),
                ...(value !== undefined ? { value } : {}),
                ...(description ? { description } : {}),
              }];
            });

          return [...packageResults, ...nativeResults];
        };
        return {
          characterId: character.id, name: character.name, fieldLevelDegrade: apply ? snapshot.status === 'unconfigured' : !character.model,
          ...(snapshot.position.ok ? { position: { ...snapshot.position.value, model: snapshot.position.value.model ?? null } } : {}),
          motions: resources('motion'), expressions: resources('expression'),
          revision: snapshot.revision, status: snapshot.status,
          externalFiles: snapshot.externalFiles.map(entry => ({ kind: entry.identity.kind, key: entry.identity.reference, source: 'externalFile' as const, status: entry.status, applicationStatus: entry.applicationStatus,
            provenance: entry.declarations.map(declaration => ({ namespace: declaration.namespace, ownerId: declaration.key.ownerId, outfitId: declaration.key.outfitId })),
            ...(entry.annotations?.[0]?.description ? { description: entry.annotations[0].description } : {}) })),
          diagnostics: [...snapshot.diagnostics, ...snapshot.externalDiagnostics.map(item => ({ code: 'external_performance_read_failed', message: item.message })), ...snapshot.reads.flatMap(read => read.diagnostics.map(item => ({
            code: `performance_source_${item.stage}_failed`, message: item.message,
          })))],
        };
      }));
      const catalog: ProjectAgentPerformanceCapabilityCatalogProjection = {
        version: 2, characters: projected.map(({ externalFiles: _externalFiles, ...character }) => character),
        lookAtTargets: characters.map(character => character.id), reactionTargets: characters.map(character => character.id),
        diagnostics: projected.flatMap(character => character.diagnostics),
        externalFiles: [...new Map(projected.flatMap(character => character.externalFiles).map(entry => [JSON.stringify([entry.kind, entry.key]), entry])).values()],
      };
      return { ok: true, value: { catalog, fingerprint: fingerprintPerformanceCapabilityCatalog(catalog) } };
    },
  };
}

function resolvePosition(document: CurrentSceneDocument, position: AgentPerformancePosition | undefined):
  | { ok: true; locator: PerformanceSceneLocator }
  | { ok: false; reason: string } {
  const failure = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
  if (!position || typeof position !== 'object') return failure('missing-position');
  switch (position.kind) {
    case 'statement':
      return typeof position.statementId === 'string'
        ? { ok: true, locator: { kind: 'statement', statementId: position.statementId } } : failure('invalid-position');
    case 'companion':
      return typeof position.statementId === 'string' && typeof position.companionId === 'string'
        ? { ok: true, locator: { kind: 'companion', statementId: position.statementId, companionId: position.companionId } } : failure('invalid-position');
    case 'insert-statement': {
      if (typeof position.target !== 'string' || !Number.isFinite(position.time)) return failure('invalid-position');
      const statementIndex = position.beforeStatementId === undefined ? document.statements.length
        : document.statements.findIndex(statement => statement.id === position.beforeStatementId);
      return statementIndex < 0 ? failure('statement-not-found') : { ok: true, locator: {
        kind: 'insert-statement', statementIndex, time: position.time, target: position.target,
      } };
    }
    case 'insert-companion': {
      if (typeof position.target !== 'string' || !Number.isFinite(position.offset)
        || (position.anchor !== 'start' && position.anchor !== 'end')) return failure('invalid-position');
      const parent = document.statements.find(statement => statement.id === position.statementId);
      if (!parent) return failure('statement-not-found');
      const companionIndex = position.beforeCompanionId === undefined ? parent.companions?.length ?? 0
        : parent.companions?.findIndex(companion => companion.id === position.beforeCompanionId) ?? -1;
      return companionIndex < 0 ? failure('companion-not-found') : { ok: true, locator: {
        kind: 'insert-companion', statementId: parent.id, companionIndex, anchor: position.anchor,
        offset: position.offset, target: position.target,
      } };
    }
    default: return failure('invalid-position');
  }
}
