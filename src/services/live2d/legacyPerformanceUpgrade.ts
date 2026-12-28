import type { LoadedTemplatePackage } from '../template-package/TemplatePackageManifest';
import type { PerformancePackageRole } from './PerformancePackage';
import {
  modelPerformanceSourceId,
  type PerformancePackageDraft,
  type PerformancePackageDraftEntry,
} from './PerformancePackageAuthoring';
import type { Live2DPerformanceReadResult, Live2DPerformanceSource } from './Live2DPerformanceSources';

export interface LegacyPerformanceEntry {
  readonly kind: 'motion' | 'expression';
  readonly key: string;
  readonly description?: string;
}

export interface LegacyPerformanceRole {
  /** Original characterPreset.id / profile character.id. */
  readonly id: string;
  /** Default editable role name shown in the upgrade dialog. */
  readonly defaultName: string;
  readonly entries: readonly LegacyPerformanceEntry[];
}

export interface LegacyPerformancePackage {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly scope: 'user' | 'project';
  readonly packageRoot: string;
  readonly manifestPath: string;
  readonly roles: readonly LegacyPerformanceRole[];
  readonly totalEntries: number;
}

export interface LegacyMatchedEntry {
  readonly legacy: LegacyPerformanceEntry;
  readonly source: Live2DPerformanceSource;
}

export interface LegacyRoleMatchResult {
  readonly matched: readonly LegacyMatchedEntry[];
  readonly unmatched: readonly LegacyPerformanceEntry[];
  readonly primarySources: readonly Live2DPerformanceSource[];
}

/** Collect writable template packages that still carry legacy v1 performanceProfiles without performanceResources. */
export function listLegacyPerformancePackages(
  packages: readonly LoadedTemplatePackage[],
): readonly LegacyPerformancePackage[] {
  const upgradedScopes = new Map<string, Set<'user' | 'project'>>();
  for (const pkg of packages) {
    if (pkg.source.scope !== 'user' && pkg.source.scope !== 'project') continue;
    if (!pkg.manifest.performanceResources) continue;
    const scopes = upgradedScopes.get(pkg.manifest.template.id) ?? new Set<'user' | 'project'>();
    scopes.add(pkg.source.scope);
    upgradedScopes.set(pkg.manifest.template.id, scopes);
  }
  const sanitizeRoleName = (value: string) => value.replace(/[@:\\/]/g, '_').trim();

  const byId = new Map<string, LegacyPerformancePackage>();
  for (const pkg of packages) {
    if (pkg.source.scope !== 'user' && pkg.source.scope !== 'project') continue;
    const { manifest } = pkg;
    if (manifest.performanceResources) continue;
    const existingUpgraded = upgradedScopes.get(manifest.template.id);
    if (existingUpgraded?.has('project') || (pkg.source.scope === 'user' && existingUpgraded?.has('user'))) {
      continue;
    }
    const profiles = manifest.performanceProfiles;
    if (!profiles?.length) continue;
    const packageRoot = pkg.source.packageRoot;
    const manifestPath = pkg.source.manifestPath ?? `${packageRoot}/manifest.v2.json`;

    const presetNames = new Map(
      (manifest.characterPresets ?? []).map(preset => [preset.id, preset.name] as const),
    );
    const rolesById = new Map<string, { id: string; defaultName: string; entries: Map<string, LegacyPerformanceEntry> }>();
    for (const profile of profiles) {
      for (const character of profile.characters ?? []) {
        let bucket = rolesById.get(character.id);
        if (!bucket) {
          bucket = {
            id: character.id,
            defaultName: sanitizeRoleName(presetNames.get(character.id) ?? '') || sanitizeRoleName(character.id) || 'role',
            entries: new Map(),
          };
          rolesById.set(character.id, bucket);
        }
        for (const kind of ['motion', 'expression'] as const) {
          const items = kind === 'motion' ? character.motions ?? [] : character.expressions ?? [];
          for (const item of items) {
            const entryKey = JSON.stringify([kind, item.key]);
            const existing = bucket.entries.get(entryKey);
            bucket.entries.set(entryKey, {
              kind,
              key: item.key,
              ...(item.description ?? existing?.description ? { description: item.description ?? existing?.description } : {}),
            });
          }
        }
      }
    }
    const roles: LegacyPerformanceRole[] = [...rolesById.values()]
      .filter(role => role.entries.size > 0)
      .map(role => ({
        id: role.id,
        defaultName: role.defaultName,
        entries: [...role.entries.values()],
      }));
    if (!roles.length) continue;

    const candidate: LegacyPerformancePackage = {
      id: manifest.template.id,
      name: manifest.template.name,
      version: manifest.template.version,
      scope: pkg.source.scope,
      packageRoot,
      manifestPath,
      roles,
      totalEntries: roles.reduce((sum, role) => sum + role.entries.length, 0),
    };
    const previous = byId.get(candidate.id);
    if (!previous || (candidate.scope === 'project' && previous.scope !== 'project')) {
      byId.set(candidate.id, candidate);
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Match legacy profile keys against a model's primary declarations. Never guesses unmatched keys. */
export function matchLegacyRoleEntries(
  role: LegacyPerformanceRole,
  readResult: Live2DPerformanceReadResult,
): LegacyRoleMatchResult {
  const primarySources = readResult.entries.filter(entry =>
    entry.modelSource.composition.every(member => member.slot === 'modelRelativePath'),
  );
  const byKey = new Map<string, Live2DPerformanceSource>();
  for (const source of primarySources) {
    const id = JSON.stringify([source.identity.kind, source.identity.key]);
    if (!byKey.has(id)) byKey.set(id, source);
  }
  const matched: LegacyMatchedEntry[] = [];
  const unmatched: LegacyPerformanceEntry[] = [];
  for (const legacy of role.entries) {
    const hit = byKey.get(JSON.stringify([legacy.kind, legacy.key]));
    if (hit) matched.push({ legacy, source: hit });
    else unmatched.push(legacy);
  }
  return { matched, unmatched, primarySources };
}

export function buildLegacyUpgradeDraft(input: {
  readonly pkg: LegacyPerformancePackage;
  readonly name: string;
  readonly roles: readonly {
    readonly roleName: string;
    readonly model: string;
    readonly selections: readonly { readonly source: Live2DPerformanceSource; readonly description?: string }[];
  }[];
}): PerformancePackageDraft {
  const roles: PerformancePackageRole[] = [];
  const roleNames = new Set<string>();
  const entries: PerformancePackageDraftEntry[] = [];
  const seenLeaf = new Set<string>();

  for (const role of input.roles) {
    const owner = role.roleName.trim();
    if (!role.selections.length) continue;
    if (!owner) throw new Error('请填写角色名。');
    if (!roleNames.has(owner)) {
      roleNames.add(owner);
      roles.push({ name: owner });
    }
    for (const { source, description } of role.selections) {
      const leaf = source.identity.key.slice(source.identity.key.lastIndexOf('/') + 1);
      const leafIdentity = JSON.stringify([owner, source.identity.kind, leaf]);
      if (seenLeaf.has(leafIdentity)) {
        throw new Error(`角色「${owner}」存在同名${source.identity.kind === 'motion' ? '动作' : '表情'}「${leaf}」，请移除或改选其中一项。`);
      }
      seenLeaf.add(leafIdentity);
      entries.push({
        id: `resource.${crypto.randomUUID()}`,
        kind: source.identity.kind,
        sourceKey: source.identity.key,
        owner,
        ...(description?.trim() ? { description: description.trim() } : {}),
        source: {
          kind: 'model',
          model: role.model,
          resourceId: modelPerformanceSourceId(source),
        },
      });
    }
  }

  if (!entries.length) {
    throw new Error('请至少匹配或选择一项动作或表情后再升级。');
  }

  return {
    id: input.pkg.id,
    name: input.name.trim() || input.pkg.name,
    roles,
    entries,
    baseManifest: input.pkg.manifestPath,
  };
}
