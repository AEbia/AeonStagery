import { packagePath, type PerformancePackageEntry, type PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraft, PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import type { TemplatePackageManifest } from '../../../services/template-package/TemplatePackageManifest';
import { leafName } from '../performanceBrowserModel';
import { packageSelectionIdentity, type PackageResourceCandidate } from '../performancePackageSelection';

export const ALL_ROLES = '__all__';
export const PUBLIC_ROLE = '';

export function roleDisplayLabel(name: string): string {
  if (name === ALL_ROLES) return '全部角色';
  if (name === PUBLIC_ROLE) return '公共（不限角色）';
  return name;
}

export function roleShortLabel(name: string | undefined): string {
  return name?.trim() ? name : '公共';
}

export function isValidRoleName(name: string): boolean {
  try {
    packagePath(name);
    return !/[@:]/.test(name);
  } catch {
    return false;
  }
}

function ensurePublicRole(roles: readonly PerformancePackageRole[]): readonly PerformancePackageRole[] {
  return roles.some(role => role.name === PUBLIC_ROLE) ? roles : [...roles, { name: PUBLIC_ROLE }];
}

function pruneEmptyPublicRole(
  roles: readonly PerformancePackageRole[],
  entries: readonly PerformancePackageDraftEntry[],
): readonly PerformancePackageRole[] {
  const hasPublicEntries = entries.some(entry => !entry.owner);
  const hasNamedRoles = roles.some(role => role.name !== PUBLIC_ROLE);
  if (!hasPublicEntries && hasNamedRoles) {
    return roles.filter(role => role.name !== PUBLIC_ROLE);
  }
  return roles;
}

/** Add candidates into a target role, skipping leaf-name collisions instead of cancelling the batch. */
export function collectEntriesIntoRole(
  draft: PerformancePackageDraft,
  targetRole: string,
  items: readonly PackageResourceCandidate[],
  removed: ReadonlyMap<string, PerformancePackageDraftEntry>,
): {
  readonly nextDraft: PerformancePackageDraft;
  readonly addedCount: number;
  readonly skippedNames: readonly string[];
} {
  const owner = targetRole || undefined;
  const roleEntries = draft.entries.filter(entry => (entry.owner ?? '') === targetRole);
  const entryIds = new Set(draft.entries.map(entry => entry.id));
  const identities = new Set(roleEntries.map(entry => packageSelectionIdentity(entry.source)));
  const names = new Set(roleEntries.map(entry => JSON.stringify([entry.kind, leafName(entry.sourceKey)])));
  const additions: PerformancePackageDraftEntry[] = [];
  const skippedNames: string[] = [];

  for (const item of items) {
    if (identities.has(item.id)) continue;
    const nameKey = JSON.stringify([item.kind, item.name]);
    if (names.has(nameKey)) {
      if (!skippedNames.includes(item.name)) skippedNames.push(item.name);
      continue;
    }
    names.add(nameKey);
    identities.add(item.id);
    const previous = removed.get(JSON.stringify([targetRole, item.kind, item.sourceKey]));
    const id = previous && !entryIds.has(previous.id) ? previous.id : `resource.${crypto.randomUUID()}`;
    entryIds.add(id);
    additions.push({
      id,
      kind: item.kind,
      sourceKey: item.sourceKey,
      ...(owner ? { owner } : {}),
      description: previous?.description ?? item.description,
      source: item.source,
    });
  }

  if (!additions.length) {
    return { nextDraft: draft, addedCount: 0, skippedNames };
  }

  const nextRoles = targetRole === PUBLIC_ROLE ? ensurePublicRole(draft.roles) : draft.roles;
  return {
    nextDraft: { ...draft, roles: nextRoles, entries: [...draft.entries, ...additions] },
    addedCount: additions.length,
    skippedNames,
  };
}

/** Move selected entries into targetRole ('' = true public owner: undefined), skipping collisions. */
export function moveEntriesToRole(
  draft: PerformancePackageDraft,
  ids: readonly string[],
  targetRole: string,
): {
  readonly nextDraft: PerformancePackageDraft;
  readonly movedIds: readonly string[];
  readonly skippedNames: readonly string[];
} {
  const moving = new Set(ids);
  const targetOwner = targetRole || undefined;
  const targetNames = new Set(
    draft.entries
      .filter(entry => (entry.owner ?? '') === targetRole && !moving.has(entry.id))
      .map(entry => JSON.stringify([entry.kind, leafName(entry.sourceKey)])),
  );
  const movableIds = new Set<string>();
  const skippedNames: string[] = [];

  for (const entry of draft.entries) {
    if (!moving.has(entry.id)) continue;
    if ((entry.owner ?? '') === targetRole) continue;
    const name = leafName(entry.sourceKey);
    const key = JSON.stringify([entry.kind, name]);
    if (targetNames.has(key)) {
      if (!skippedNames.includes(name)) skippedNames.push(name);
      continue;
    }
    targetNames.add(key);
    movableIds.add(entry.id);
  }

  if (!movableIds.size) {
    return { nextDraft: draft, movedIds: [], skippedNames };
  }

  const nextEntries = draft.entries.map(entry => {
    if (!movableIds.has(entry.id)) return entry;
    const { owner: _previousOwner, ...rest } = entry;
    return targetOwner ? { ...rest, owner: targetOwner } : rest;
  });
  const withPublic = targetRole === PUBLIC_ROLE ? ensurePublicRole(draft.roles) : draft.roles;
  const nextRoles = pruneEmptyPublicRole(withPublic, nextEntries);

  return {
    nextDraft: { ...draft, roles: nextRoles, entries: nextEntries },
    movedIds: [...movableIds],
    skippedNames,
  };
}

function parentPrefixOf(sourceKey: string): string {
  const slash = sourceKey.lastIndexOf('/');
  return slash < 0 ? '' : sourceKey.slice(0, slash);
}

function shortOwnerOf(prefix: string): string {
  if (!prefix) return PUBLIC_ROLE;
  return prefix.split('/').at(-1) ?? PUBLIC_ROLE;
}

/**
 * Group model resources by directory into package roles:
 * - Unprefixed keys map to true public entries (`owner: undefined`), never a fake `'通用'` role.
 * - Penultimate directory names are used by default; colliding leaf names across distinct parent
 *   prefixes (e.g. `bandA/alice/wave` vs `bandB/alice/wave`) automatically disambiguate using full prefix.
 */
export function autoCreateRolesFromCandidates(
  draft: PerformancePackageDraft,
  items: readonly PackageResourceCandidate[],
  removed: ReadonlyMap<string, PerformancePackageDraftEntry>,
): {
  readonly nextDraft: PerformancePackageDraft;
  readonly createdOwners: readonly string[];
  readonly firstRole: string;
  readonly addedCount: number;
  readonly skippedNames: readonly string[];
  readonly error?: string;
} {
  if (!items.length) {
    return {
      nextDraft: draft,
      createdOwners: [],
      firstRole: '',
      addedCount: 0,
      skippedNames: [],
      error: '这个模型里没有可用的动作或表情，请换一个模型。',
    };
  }

  // Detect penultimate-name groups that have leaf-name collisions across distinct prefixes
  // (or against existing entries already present under that short owner).
  const existingByOwner = new Map<string, Map<string, string>>();
  for (const entry of draft.entries) {
    const owner = entry.owner ?? PUBLIC_ROLE;
    const map = existingByOwner.get(owner) ?? new Map<string, string>();
    map.set(JSON.stringify([entry.kind, leafName(entry.sourceKey)]), entry.sourceKey);
    existingByOwner.set(owner, map);
  }

  const seenByShort = new Map<string, Map<string, string>>();
  const disambiguateShort = new Set<string>();
  for (const item of items) {
    const prefix = parentPrefixOf(item.sourceKey);
    const shortOwner = shortOwnerOf(prefix);
    if (!shortOwner) continue;
    const leafKey = JSON.stringify([item.kind, item.name]);
    const existingSource = existingByOwner.get(shortOwner)?.get(leafKey);
    if (existingSource && existingSource !== item.sourceKey && parentPrefixOf(existingSource) !== prefix) {
      disambiguateShort.add(shortOwner);
    }
    const group = seenByShort.get(shortOwner) ?? new Map<string, string>();
    const prevPrefix = group.get(leafKey);
    if (prevPrefix !== undefined && prevPrefix !== prefix) {
      disambiguateShort.add(shortOwner);
    } else {
      group.set(leafKey, prefix);
      seenByShort.set(shortOwner, group);
    }
  }

  const roles = new Map<string, PerformancePackageRole>(draft.roles.map(role => [role.name, role]));
  const entryIds = new Set(draft.entries.map(entry => entry.id));
  const identities = new Set(draft.entries.map(entry => JSON.stringify([entry.owner ?? PUBLIC_ROLE, entry.kind, entry.sourceKey])));
  const names = new Set(draft.entries.map(entry => JSON.stringify([entry.owner ?? PUBLIC_ROLE, entry.kind, leafName(entry.sourceKey)])));
  const additions: PerformancePackageDraftEntry[] = [];
  const createdOwners = new Set<string>();
  const skippedNames: string[] = [];
  let firstRole = '';
  let firstNamedRole = '';

  for (const item of items) {
    const prefix = parentPrefixOf(item.sourceKey);
    const shortOwner = shortOwnerOf(prefix);
    const owner = shortOwner === PUBLIC_ROLE
      ? PUBLIC_ROLE
      : disambiguateShort.has(shortOwner)
        ? prefix
        : shortOwner;
    if (owner !== PUBLIC_ROLE && !isValidRoleName(owner)) {
      return {
        nextDraft: draft,
        createdOwners: [],
        firstRole: '',
        addedCount: 0,
        skippedNames: [],
        error: `目录名「${owner}」不能用作角色名，请手动建角色再挑选动作。`,
      };
    }
    firstRole ||= owner;
    if (owner !== PUBLIC_ROLE) firstNamedRole ||= owner;
    createdOwners.add(owner);
    const identity = JSON.stringify([owner, item.kind, item.sourceKey]);
    if (identities.has(identity)) continue;
    const nameKey = JSON.stringify([owner, item.kind, item.name]);
    if (names.has(nameKey)) {
      if (!skippedNames.includes(item.name)) skippedNames.push(item.name);
      continue;
    }
    roles.set(owner, roles.get(owner) ?? { name: owner });
    identities.add(identity);
    names.add(nameKey);
    const previous = removed.get(identity);
    const id = previous && !entryIds.has(previous.id) ? previous.id : `resource.${crypto.randomUUID()}`;
    entryIds.add(id);
    additions.push({
      id,
      kind: item.kind,
      sourceKey: item.sourceKey,
      ...(owner ? { owner } : {}),
      description: previous?.description ?? item.description,
      source: item.source,
    });
  }

  const orderedRoles = [
    ...[...roles.values()].filter(role => role.name !== PUBLIC_ROLE),
    ...[...roles.values()].filter(role => role.name === PUBLIC_ROLE),
  ];

  return {
    nextDraft: {
      ...draft,
      name: draft.name || 'Live2D 动作包',
      roles: orderedRoles,
      entries: [...draft.entries, ...additions],
    },
    createdOwners: [...createdOwners],
    firstRole: firstNamedRole || firstRole,
    addedCount: additions.length,
    skippedNames,
  };
}

/** Check both deleted entries/roles and owner-reassigned entries before publishing a package save. */
export function findAffectedEntriesForUsageCheck(
  previousEntries: readonly PerformancePackageEntry[],
  nextEntries: readonly PerformancePackageDraftEntry[],
): {
  readonly deleted: readonly PerformancePackageEntry[];
  readonly ownerChanged: readonly PerformancePackageEntry[];
} {
  const nextById = new Map(nextEntries.map(entry => [entry.id, entry]));
  const deleted: PerformancePackageEntry[] = [];
  const ownerChanged: PerformancePackageEntry[] = [];
  for (const entry of previousEntries) {
    const next = nextById.get(entry.id);
    if (!next) {
      deleted.push(entry);
    } else if ((next.owner ?? undefined) !== (entry.owner ?? undefined)) {
      ownerChanged.push(entry);
    }
  }
  return { deleted, ownerChanged };
}

export function formatRuntimeFamilyBadge(manifest: TemplatePackageManifest): string {
  const entries = manifest.performanceResources?.entries ?? [];
  let hasC2 = false;
  let hasC3 = false;
  for (const entry of entries) {
    const format = entry.files[0]?.format;
    if (!format) continue;
    if (format.startsWith('cubism2')) hasC2 = true;
    else hasC3 = true;
  }
  if (hasC2 && hasC3) return 'Cubism 2 / 3+';
  if (hasC2) return 'Cubism 2';
  if (hasC3) return 'Cubism 3+';
  return '';
}

export function formatSkippedNotice(actionVerb: string, count: number, skippedNames: readonly string[]): string {
  const preview = skippedNames.slice(0, 3).join('、');
  const suffix = skippedNames.length > 3 ? ` 等 ${skippedNames.length} 项` : '';
  return `${actionVerb} ${count} 项，跳过 ${skippedNames.length} 项同名：${preview}${suffix}`;
}
