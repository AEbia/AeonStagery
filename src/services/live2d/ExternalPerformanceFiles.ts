import type { PerformanceCatalogAnnotation } from './Live2DPerformanceCatalog';
import type { IFileAccess } from '../io/IFileAccess';
import type { ResourceCandidate } from '../resource-authoring/ResourceAuthoringTypes';
import { performanceFileKind } from '../resource-authoring/PerformanceFileKinds';
import { readLive2DPerformanceFileMetadata } from './Live2DPerformanceFileMetadata';
import type { Live2DPerformanceFileMetadata } from './Live2DPerformanceSources';

export interface ExternalPerformanceIdentity {
  readonly source: 'externalFile';
  /** Project path, @mount path, or namespace@asset-relative path; never a template absolute path. */
  readonly reference: string;
  readonly kind: 'motion' | 'expression';
}

export interface ExternalPerformanceCatalogEntry {
  readonly identity: ExternalPerformanceIdentity;
  readonly name: string;
  /** Retains explicit aliases, owner/outfit and declaration metadata independently of file facts. */
  readonly declarations: readonly ResourceCandidate[];
  readonly status: 'discovered' | 'failed';
  readonly applicationStatus: 'unsupported';
  readonly annotations?: readonly PerformanceCatalogAnnotation[];
  readonly metadata?: Live2DPerformanceFileMetadata;
}

export interface ExternalPerformanceDiscoveryResult {
  readonly entries: readonly ExternalPerformanceCatalogEntry[];
  readonly diagnostics: readonly { reference: string; message: string }[];
}

/** Listing performs no file reads, materialization, registration or runtime work. */
export async function discoverExternalPerformanceFiles(
  candidates: readonly ResourceCandidate[],
  fileAccess: Pick<IFileAccess, 'readFile'>,
  resolveForRead: (candidate: ResourceCandidate) => Promise<string>,
  includeFileMetadata = false,
): Promise<ExternalPerformanceDiscoveryResult> {
  const groups = new Map<string, ResourceCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.key.kind !== 'live2dMotion' && candidate.key.kind !== 'live2dExpression') continue;
    const format = performanceFileKind(candidate.portablePath);
    if (!format || format.kind !== candidate.key.kind) continue;
    const reference = candidate.namespace === 'project' ? candidate.portablePath : `${candidate.namespace}@${candidate.portablePath}`;
    const key = JSON.stringify([reference, candidate.key.kind]);
    const declarations = groups.get(key) ?? [];
    if (!declarations.some(item => JSON.stringify(item) === JSON.stringify(candidate))) declarations.push(candidate);
    groups.set(key, declarations);
  }
  const entries: ExternalPerformanceCatalogEntry[] = [];
  const diagnostics: { reference: string; message: string }[] = [];
  for (const declarations of groups.values()) {
    const candidate = declarations[0];
    const reference = candidate.namespace === 'project' ? candidate.portablePath : `${candidate.namespace}@${candidate.portablePath}`;
    const identity: ExternalPerformanceIdentity = { source: 'externalFile', reference, kind: candidate.key.kind === 'live2dMotion' ? 'motion' : 'expression' };
    let metadata: Live2DPerformanceFileMetadata | undefined;
    let status: ExternalPerformanceCatalogEntry['status'] = 'discovered';
    if (includeFileMetadata) {
      try {
        const resolvedPath = await resolveForRead(candidate);
        const file = await fileAccess.readFile(resolvedPath);
        metadata = readLive2DPerformanceFileMetadata(file.data, identity.kind, { kind: 'file', reference, resolvedPath });
      } catch (error) {
        status = 'failed';
        diagnostics.push({ reference, message: error instanceof Error ? error.message : String(error) });
      }
    }
    entries.push({ identity, name: candidate.key.name, declarations, status, applicationStatus: 'unsupported', ...(metadata ? { metadata } : {}) });
  }
  entries.sort((left, right) => left.identity.reference.localeCompare(right.identity.reference) || left.identity.kind.localeCompare(right.identity.kind));
  return { entries, diagnostics };
}

export type ExternalPerformanceFileResolution =
  | { readonly status: 'resolved'; readonly entry: ExternalPerformanceCatalogEntry }
  | { readonly status: 'not-found' | 'ambiguous'; readonly entries: readonly ExternalPerformanceCatalogEntry[]; readonly diagnostic: { readonly code: 'not-found' | 'ambiguous'; readonly message: string } };

/** Exact portable references win; display names must be unique across discovered sources. */
export function resolveExternalPerformanceFile(
  discovery: ExternalPerformanceDiscoveryResult,
  input: string,
  kind: ExternalPerformanceIdentity['kind'],
): ExternalPerformanceFileResolution {
  const exact = discovery.entries.filter(entry => entry.identity.kind === kind && entry.identity.reference === input);
  const entries = exact.length ? exact : discovery.entries.filter(entry => entry.identity.kind === kind && entry.declarations.some(declaration =>
    declaration.key.name === input || `${declaration.namespace}@${declaration.key.ownerId ? `${declaration.key.ownerId}:` : ''}${declaration.key.name}` === input));
  if (entries.length === 1) return { status: 'resolved', entry: entries[0] };
  const status = entries.length ? 'ambiguous' : 'not-found';
  return { status, entries, diagnostic: { code: status, message: status === 'ambiguous' ? `Multiple files match: ${input}` : `No performance file matches: ${input}` } };
}
