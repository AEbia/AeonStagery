import type { CurrentSceneDocument } from '../../../api/types/semantic-scene';
import { parsePerformanceShortName } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraft } from '../../../services/live2d/PerformancePackageAuthoring';
import { leafName, matchPerformanceOwner } from '../performanceBrowserModel';
import type { PerformanceWorkbenchContext } from '../../hooks/useAppDialogs';

export interface SceneModelOption {
  readonly model: string;
  readonly label: string;
  readonly characterId: string;
  readonly characterName: string;
  readonly variantName?: string;
  readonly isPrimary: boolean;
}

const recentDiskModels = new Map<string, string[]>();
const recentPreviewActors = new Map<string, string>();
const MAX_RECENT_MODELS = 8;

function scopeKey(projectRoot: string | null | undefined): string {
  return projectRoot?.trim() || '__global__';
}

export function getRecentWorkbenchModels(projectRoot: string | null | undefined): readonly string[] {
  return recentDiskModels.get(scopeKey(projectRoot)) ?? [];
}

export function rememberWorkbenchModel(projectRoot: string | null | undefined, modelPath: string): void {
  const normalized = modelPath.trim();
  if (!normalized) return;
  const key = scopeKey(projectRoot);
  const current = recentDiskModels.get(key) ?? [];
  const next = [normalized, ...current.filter(item => item !== normalized)].slice(0, MAX_RECENT_MODELS);
  recentDiskModels.set(key, next);
}

export function getRememberedPreviewActor(projectRoot: string | null | undefined): string {
  return recentPreviewActors.get(scopeKey(projectRoot)) ?? '';
}

export function rememberPreviewActor(projectRoot: string | null | undefined, actor: string): void {
  const key = scopeKey(projectRoot);
  if (!actor.trim()) recentPreviewActors.delete(key);
  else recentPreviewActors.set(key, actor);
}

export function clearWorkbenchSessionMemory(): void {
  recentDiskModels.clear();
  recentPreviewActors.clear();
}

/** Extract current scene characters' primary models, variants, and entrance outfit models without disk I/O. */
export function extractSceneModels(document: CurrentSceneDocument | null): SceneModelOption[] {
  if (!document) return [];
  const byModel = new Map<string, SceneModelOption>();
  const characters = document.meta.characters ?? [];
  const charById = new Map(characters.map(character => [character.id, character]));

  const add = (option: SceneModelOption) => {
    const model = option.model.trim();
    if (!model) return;
    const existing = byModel.get(model);
    if (!existing) {
      byModel.set(model, { ...option, model });
      return;
    }
    if (existing.characterId !== option.characterId && !existing.label.includes(option.characterName)) {
      byModel.set(model, { ...existing, label: `${existing.label} / ${option.characterName}` });
    }
  };

  for (const character of characters) {
    const characterName = character.name?.trim() || character.id;
    const hasVariants = Boolean(character.variants?.some(variant => variant.model?.trim()));
    if (character.model?.trim()) {
      add({
        model: character.model,
        label: hasVariants ? `${characterName} · 主模型` : characterName,
        characterId: character.id,
        characterName,
        isPrimary: true,
      });
    }
    for (const variant of character.variants ?? []) {
      if (!variant.model?.trim()) continue;
      const variantName = variant.name?.trim() || leafName(variant.model);
      add({
        model: variant.model,
        label: `${characterName} · ${variantName}`,
        characterId: character.id,
        characterName,
        variantName,
        isPrimary: false,
      });
    }
  }

  for (const statement of document.statements ?? []) {
    if (statement.type !== 'characterPresence' || statement.params.mode !== 'enter') continue;
    const model = typeof statement.params.model === 'string' ? statement.params.model.trim() : '';
    if (!model || byModel.has(model)) continue;
    const character = charById.get(statement.params.id);
    const characterName = character?.name?.trim() || statement.params.id;
    add({
      model,
      label: `${characterName} · ${leafName(model)}`,
      characterId: statement.params.id,
      characterName,
      variantName: leafName(model),
      isPrimary: false,
    });
  }

  return [...byModel.values()];
}

/** Pick the best scene model matching a package role (explicit binding -> character name -> path heuristic). */
export function findMatchingSceneModel(
  roleName: string,
  sceneModels: readonly SceneModelOption[],
  modelOwners?: Readonly<Record<string, string>>,
): string | undefined {
  if (!sceneModels.length) return undefined;
  if (!roleName) return sceneModels[0]?.model;

  const bound = sceneModels.find(item => modelOwners?.[item.model] === roleName);
  if (bound) return bound.model;

  const normalizedRole = roleName.trim().toLocaleLowerCase();
  const roleLeaf = leafName(roleName).trim().toLocaleLowerCase();
  const byName = sceneModels.find(item => {
    const name = item.characterName.trim().toLocaleLowerCase();
    const id = item.characterId.trim().toLocaleLowerCase();
    return name === normalizedRole || id === normalizedRole || name === roleLeaf || id === roleLeaf;
  });
  if (byName) return byName.model;

  const byPath = sceneModels.find(item => matchPerformanceOwner(item.model, [roleName]) === roleName);
  return byPath?.model;
}

export interface InitialWorkbenchTarget {
  readonly packageId?: string;
  readonly roleName?: string;
  readonly entryId?: string;
  readonly previewActor?: string;
}

/** Resolve initial package/role/entry selection when launched from an Inspector picker. */
export function resolveInitialWorkbenchTarget(
  context: PerformanceWorkbenchContext | undefined,
  drafts: readonly PerformancePackageDraft[],
  modelOwners?: Readonly<Record<string, string>>,
): InitialWorkbenchTarget | null {
  if (!context) return null;
  const previewActor = context.modelPath?.trim() || undefined;
  const boundOwner = previewActor ? modelOwners?.[previewActor] : undefined;

  if (context.key) {
    try {
      const parsed = parsePerformanceShortName(context.key);
      const candidates = parsed.namespace
        ? drafts.filter(draft => draft.id === parsed.namespace)
        : drafts;
      for (const draft of candidates) {
        const matched = draft.entries.find(entry => {
          if (context.kind && entry.kind !== context.kind) return false;
          if (leafName(entry.sourceKey) !== parsed.name && entry.sourceKey !== context.key) return false;
          if (parsed.owner) {
            return entry.owner === parsed.owner || (entry.owner ? leafName(entry.owner) === parsed.owner : false);
          }
          if (boundOwner && entry.owner === boundOwner) return true;
          return !parsed.owner;
        });
        if (matched) {
          return {
            packageId: draft.id,
            roleName: matched.owner ?? '',
            entryId: matched.id,
            previewActor,
          };
        }
      }
    } catch {
      // Exact SDK keys with slashes can still match entry.sourceKey directly.
      for (const draft of drafts) {
        const matched = draft.entries.find(entry =>
          (!context.kind || entry.kind === context.kind) && entry.sourceKey === context.key,
        );
        if (matched) {
          return {
            packageId: draft.id,
            roleName: matched.owner ?? '',
            entryId: matched.id,
            previewActor,
          };
        }
      }
    }
  }

  for (const draft of drafts) {
    const roleNames = draft.roles.map(role => role.name).filter(Boolean);
    if (!roleNames.length) continue;
    const matchedRole = (boundOwner && roleNames.includes(boundOwner) ? boundOwner : undefined)
      ?? matchPerformanceOwner(previewActor ?? '', roleNames, context.characterId, context.characterName);
    if (matchedRole) {
      return { packageId: draft.id, roleName: matchedRole, previewActor };
    }
  }

  return previewActor ? { previewActor } : null;
}
