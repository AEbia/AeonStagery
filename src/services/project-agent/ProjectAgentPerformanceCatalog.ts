import type { AgentResolvedPerformancePosition, AgentSearchCharacterCapabilitiesArgs } from '../../api/types/project-agent';
import type {
  PerformanceCapabilityCatalogV1,
  PerformanceProfileKeyEntryV1,
} from '../ai-authoring/performance/PerformanceProfileTypes';

/**
 * System-prompt slot where the host injects the bounded performance catalog
 * (ADR0023). Small catalogs are injected directly; large catalogs become a
 * bounded summary with exact keys available through a paginated read tool.
 */
export const PROJECT_AGENT_CAPABILITY_CATALOG_SLOT = '{{capability_catalog}}';

export interface ProjectAgentPerformanceCatalogResolution {
  readonly catalog: ProjectAgentCapabilityCatalog;
  /** Stable fingerprint of the catalog + provider inputs (refresh trigger). */
  readonly fingerprint: string;
}

export interface ProjectAgentPerformanceCatalogResolver {
  /**
   * Recompute the bounded catalog for ALL target-scene characters from the
   * current scene character directory, the character/model binding and the
   * performance profile provider, intersected with actual model
   * motions/expressions. Failures never block the task; the last injected
   * catalog stays in effect.
   */
  resolve(query?: AgentSearchCharacterCapabilitiesArgs): Promise<
    | { ok: true; value: ProjectAgentPerformanceCatalogResolution }
    | { ok: false; code: string; message: string; reason?: string }
  >;
}

/**
 * Capability-preserving model projection. The formal catalog keeps profile
 * provenance for enhancement processors; the Agent only needs valid keys,
 * their useful descriptions, targets, and concise degradation diagnostics.
 */
export interface ProjectAgentPerformanceCapabilityCatalogProjection {
  readonly version: 2;
  readonly externalFiles?: readonly ProjectAgentExternalPerformanceResource[];
  readonly characters: readonly {
    readonly characterId: string;
    readonly name: string;
    readonly fieldLevelDegrade: boolean;
    readonly position?: AgentResolvedPerformancePosition;
    readonly revision?: string;
    readonly status?: string;
    readonly motions: readonly ProjectAgentPerformanceCapabilityKey[];
    readonly expressions: readonly ProjectAgentPerformanceCapabilityKey[];
  }[];
  readonly lookAtTargets: readonly string[];
  readonly reactionTargets: readonly string[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly characterId?: string;
    readonly key?: string;
  }[];
}

export interface ProjectAgentExternalPerformanceResource {
  readonly kind: 'motion' | 'expression';
  readonly key: string;
  readonly source: 'externalFile';
  readonly description?: string;
  readonly provenance?: readonly { readonly namespace: string; readonly ownerId?: string; readonly outfitId?: string }[];
  readonly status: 'discovered' | 'failed';
  readonly applicationStatus: 'unsupported';
}

export interface ProjectAgentPerformanceCapabilityKey {
  readonly key: string;
  readonly description?: string;
  readonly model?: string;
  readonly status?: 'selectable' | 'target-mismatch' | 'unsupported' | 'failed';
  readonly value?: string | { readonly kind: 'resource'; readonly key: string };
  readonly source?: 'package' | 'native';
  readonly owner?: string;
  readonly packageName?: string;
}

export type ProjectAgentCapabilityCatalog = PerformanceCapabilityCatalogV1 | ProjectAgentPerformanceCapabilityCatalogProjection;

/**
 * Collapse raw keys plus the duplicated profile/intersection records into one
 * model-visible entry per key. This does not alter the source catalog or the
 * fingerprint used to refresh it.
 */
export function projectPerformanceCapabilityCatalogForAgent(
  catalog: ProjectAgentCapabilityCatalog,
): ProjectAgentPerformanceCapabilityCatalogProjection {
  if (catalog.version === 2) return {
    version: 2,
    characters: catalog.characters.map(character => ({
      characterId: character.characterId, name: character.name, fieldLevelDegrade: character.fieldLevelDegrade,
      ...(character.position ? { position: character.position } : {}),
      ...(character.revision !== undefined ? { revision: character.revision } : {}),
      ...(character.status !== undefined ? { status: character.status } : {}),
      motions: character.motions.map(projectResourceKey), expressions: character.expressions.map(projectResourceKey),
    })),
    ...(catalog.externalFiles ? { externalFiles: catalog.externalFiles.map(entry => ({
      kind: entry.kind, key: entry.key, source: entry.source, status: entry.status, applicationStatus: entry.applicationStatus,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.provenance ? { provenance: entry.provenance.map(source => ({
        namespace: source.namespace,
        ...(source.ownerId !== undefined ? { ownerId: source.ownerId } : {}),
        ...(source.outfitId !== undefined ? { outfitId: source.outfitId } : {}),
      })) } : {}),
    })) } : {}),
    lookAtTargets: [...catalog.lookAtTargets], reactionTargets: [...catalog.reactionTargets],
    diagnostics: catalog.diagnostics.map(item => ({ code: item.code, message: item.message,
      ...(item.characterId !== undefined ? { characterId: item.characterId } : {}),
      ...(item.key !== undefined ? { key: item.key } : {}),
    })),
  };
  const legacy = catalog;
  return {
    version: 2,
    characters: legacy.characters.map((character) => ({
      characterId: character.characterId,
      name: character.name,
      fieldLevelDegrade: character.fieldLevelDegrade,
      motions: projectCapabilityKeys(character.motions, character.profile?.motions),
      expressions: projectCapabilityKeys(character.expressions, character.profile?.expressions),
    })),
    lookAtTargets: [...catalog.lookAtTargets],
    reactionTargets: [...catalog.reactionTargets],
    diagnostics: catalog.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      message: diagnostic.message,
      ...(diagnostic.characterId ? { characterId: diagnostic.characterId } : {}),
      ...(diagnostic.key ? { key: diagnostic.key } : {}),
    })),
  };
}

/** Allowlist at the AI boundary, including values from older host adapters. */
function projectResourceKey(entry: ProjectAgentPerformanceCapabilityKey): ProjectAgentPerformanceCapabilityKey {
  return {
    key: entry.key,
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.value !== undefined ? { value: typeof entry.value === 'string' ? entry.value : { kind: entry.value.kind, key: entry.value.key } } : {}),
    ...(entry.source !== undefined ? { source: entry.source } : {}),
    ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
    ...(entry.packageName !== undefined ? { packageName: entry.packageName } : {}),
  };
}

export const MAX_AGENT_CAPABILITY_CATALOG_BYTES = 16_384;

interface CapabilityNamespaceSummary {
  readonly prefix: string;
  motionCount: number;
  expressionCount: number;
}

interface CapabilityCharacterSummary {
  readonly characterId: string;
  readonly name: string;
  readonly fieldLevelDegrade: boolean;
  readonly models: readonly string[];
  readonly motionCount: number;
  readonly expressionCount: number;
  readonly namespaceCount: number;
  readonly namespaces: CapabilityNamespaceSummary[];
  namespacesTruncated: boolean;
}

/** Group package keys by `pkg@owner:` / `pkg@`, owner-qualified keys by `owner:`, and slash keys by prefix through last `/`; bare keys use "". */
function capabilityNamespacePrefix(key: string): string {
  const at = key.indexOf('@');
  if (at > 0) {
    const colon = key.indexOf(':', at + 1);
    return colon > at ? key.slice(0, colon + 1) : key.slice(0, at + 1);
  }
  const colon = key.indexOf(':');
  if (colon > 0) return key.slice(0, colon + 1);
  return key.slice(0, key.lastIndexOf('/') + 1);
}

function summarizeCapabilityNamespaces(character: ProjectAgentPerformanceCapabilityCatalogProjection['characters'][number]): CapabilityNamespaceSummary[] {
  const namespaces = new Map<string, CapabilityNamespaceSummary>();
  for (const [kind, keys] of [['motionCount', character.motions], ['expressionCount', character.expressions]] as const) {
    for (const resource of keys) {
      const prefix = capabilityNamespacePrefix(resource.key);
      const entry = namespaces.get(prefix) ?? { prefix, motionCount: 0, expressionCount: 0 };
      entry[kind] += 1;
      namespaces.set(prefix, entry);
    }
  }
  return [...namespaces.values()].sort((a, b) => a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0);
}

/** Never let a model's full motion dictionary become unbounded fixed context. */
export function serializePerformanceCapabilityCatalogForAgent(
  catalog: ProjectAgentCapabilityCatalog,
): string {
  const projection = projectPerformanceCapabilityCatalogForAgent(catalog);
  const full = JSON.stringify(projection);
  const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
  if (byteLength(full) <= MAX_AGENT_CAPABILITY_CATALOG_BYTES) return full;

  const summary = {
    version: 2,
    truncated: true,
    queryTool: 'searchCharacterCapabilities',
    characterCount: catalog.characters.length,
    externalFileCount: projection.externalFiles?.length ?? 0,
    characters: [] as CapabilityCharacterSummary[],
    diagnostics: catalog.diagnostics.slice(0, 10).map((item) => ({
      code: item.code.slice(0, 120), message: item.message.slice(0, 200),
    })),
    diagnosticCount: catalog.diagnostics.length,
  };
  const pendingNamespaces: { character: CapabilityCharacterSummary; entries: CapabilityNamespaceSummary[] }[] = [];
  // Reserve character identities/counts before spending space on namespaces.
  for (const character of projection.characters) {
    const namespaces = summarizeCapabilityNamespaces(character);
    const item: CapabilityCharacterSummary = {
      characterId: character.characterId,
      name: character.name.slice(0, 120),
      fieldLevelDegrade: character.fieldLevelDegrade,
      models: [...new Set([...character.motions, ...character.expressions].flatMap(entry => entry.model ? [entry.model] : []))],
      motionCount: character.motions.length,
      expressionCount: character.expressions.length,
      namespaceCount: namespaces.length,
      namespaces: [],
      namespacesTruncated: namespaces.length > 0,
    };
    summary.characters.push(item);
    if (byteLength(JSON.stringify(summary)) > MAX_AGENT_CAPABILITY_CATALOG_BYTES) {
      summary.characters.pop();
      break;
    }
    pendingNamespaces.push({ character: item, entries: namespaces });
  }
  for (const { character, entries } of pendingNamespaces) {
    for (const entry of entries) {
      character.namespaces.push(entry);
      character.namespacesTruncated = character.namespaces.length < entries.length;
      if (byteLength(JSON.stringify(summary)) > MAX_AGENT_CAPABILITY_CATALOG_BYTES) {
        character.namespaces.pop();
        character.namespacesTruncated = true;
        break;
      }
    }
  }
  return JSON.stringify(summary);
}

/**
 * Directly inject the catalog into the system prompt by replacing the slot.
 * Without the slot (legacy prompts), append a bounded catalog section.
 */
export function injectPerformanceCapabilityCatalog(
  systemPrompt: string,
  catalog: ProjectAgentCapabilityCatalog,
): string {
  const json = serializePerformanceCapabilityCatalogForAgent(catalog);
  if (systemPrompt.includes(PROJECT_AGENT_CAPABILITY_CATALOG_SLOT)) {
    return systemPrompt.replace(
      PROJECT_AGENT_CAPABILITY_CATALOG_SLOT,
      `\`\`\`json\n${json}\n\`\`\``,
    );
  }
  return [
    systemPrompt,
    '',
    'Bounded performance capability catalog (host-injected, current target scene):',
    '```json',
    json,
    '```',
  ].join('\n');
}

/** Deterministic fingerprint of a catalog for refresh-on-change decisions. */
export function fingerprintPerformanceCapabilityCatalog(catalog: ProjectAgentCapabilityCatalog): string {
  const json = JSON.stringify(catalog);
  let hash = 2166136261;
  for (let index = 0; index < json.length; index++) hash = Math.imul(hash ^ json.charCodeAt(index), 16777619);
  return `agent-performance:${(hash >>> 0).toString(16)}:${json.length}`;
}

function projectCapabilityKeys(
  keys: readonly string[],
  profileKeys: readonly PerformanceProfileKeyEntryV1[] | undefined,
): ProjectAgentPerformanceCapabilityKey[] {
  const descriptions = new Map(
    (profileKeys ?? [])
      .filter((entry) => typeof entry.description === 'string' && entry.description.trim().length > 0)
      .map((entry) => [entry.key, entry.description!.trim()] as const),
  );
  return keys.map((key) => {
    const description = descriptions.get(key);
    return { key, ...(description ? { description } : {}) };
  });
}
