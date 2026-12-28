import type { Live2DPerformanceFileMetadata } from './Live2DPerformanceSources';

export type PerformanceKind = 'motion' | 'expression';
export interface PerformancePackageFile {
  readonly file: string;
  readonly format: Live2DPerformanceFileMetadata['format'];
  readonly parameterIds: readonly string[];
  readonly durationSeconds?: number;
  readonly fadeInSeconds?: number;
  readonly fadeOutSeconds?: number;
}
export interface PerformancePackageEntry {
  readonly id: string;
  readonly kind: PerformanceKind;
  readonly name: string;
  /** Original SDK key, including its directory prefix. Never an alias. */
  readonly sourceKey: string;
  readonly owner?: string;
  readonly description?: string;
  readonly files: readonly PerformancePackageFile[];
}
export interface PerformancePackageDocument {
  readonly schemaVersion: 1;
  readonly entries: readonly PerformancePackageEntry[];
  /** Package characters are independent of scene characters and preview models. */
  readonly roles?: readonly PerformancePackageRole[];
}
export interface PerformancePackageRole {
  readonly name: string;
}

export function parsePerformancePackageRoles(input: unknown): readonly PerformancePackageRole[] {
  if (!Array.isArray(input)) throw new Error('Invalid performance package roles');
  const names = new Set<string>();
  return input.map(raw => {
    const role = packageRecord(raw);
    const name = packagePath(role.name);
    if (/[@:]/.test(name)) throw new Error('角色名不能包含 @ 或 :。');
    if (names.has(name)) throw new Error('动作包中已有同名角色，请使用其他名称。');
    names.add(name);
    return { ...role, name };
  });
}

export function packageRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected performance package object');
  return value as Record<string, unknown>;
}
export function packageString(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) throw new Error('Expected nonempty performance package string');
  return value;
}
function performanceKey(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected nonempty performance key');
  return value;
}
export function packagePath(value: unknown): string {
  const path = packageString(value);
  if (/^(?:\/|[A-Za-z]:|[a-z]+:)/i.test(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid package path: ${path}`);
  }
  return path;
}
export function packageId(value: unknown): string {
  const id = packageString(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`Invalid package id: ${id}`);
  return id;
}

/** Independently versioned embedded artifact; preserve admitted extension fields. */
export function parsePerformancePackage(input: unknown): PerformancePackageDocument {
  const doc = packageRecord(input);
  if (doc.schemaVersion !== 1 || !Array.isArray(doc.entries)) throw new Error('Unsupported performance package contract');
  const ids = new Set<string>();
  const entries = doc.entries.map(raw => {
    const entry = packageRecord(raw);
    const id = packageString(entry.id);
    if (ids.has(id)) throw new Error(`Duplicate performance entry: ${id}`);
    ids.add(id);
    if (entry.kind !== 'motion' && entry.kind !== 'expression') throw new Error('Unsupported performance kind');
    const kind = entry.kind;
    const name = performanceKey(entry.name);
    if (/[\\/@:]/.test(name)) throw new Error('Performance short name must be a leaf name');
    if (entry.owner !== undefined) packagePath(entry.owner);
    if (entry.description !== undefined && typeof entry.description !== 'string') throw new Error('Invalid description');
    if (!Array.isArray(entry.files) || !entry.files.length) throw new Error('Performance entry has no files');
    const files = entry.files.map(rawFile => {
      const file = packageRecord(rawFile);
      const format = file.format;
      if (!(kind === 'motion' ? ['cubism2-motion', 'cubism3-motion'] : ['cubism2-expression', 'cubism3-expression']).includes(String(format))) throw new Error('Performance format does not match its kind');
      if (!Array.isArray(file.parameterIds) || file.parameterIds.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid parameter ids');
      for (const key of ['durationSeconds', 'fadeInSeconds', 'fadeOutSeconds']) {
        if (file[key] !== undefined && (typeof file[key] !== 'number' || !Number.isFinite(file[key]) || (key === 'durationSeconds' && file[key] <= 0))) throw new Error(`Invalid ${key}`);
      }
      return { ...file, file: packagePath(file.file), format, parameterIds: [...file.parameterIds] } as unknown as PerformancePackageFile;
    });
    return { ...entry, id, name, kind, sourceKey: performanceKey(entry.sourceKey), files } as unknown as PerformancePackageEntry;
  });
  const roles = doc.roles === undefined ? undefined : parsePerformancePackageRoles(doc.roles);
  return { ...doc, schemaVersion: 1, entries, ...(roles ? { roles } : {}) };
}

export interface PerformanceShortName {
  readonly namespace?: string;
  readonly owner?: string;
  readonly name: string;
}
/** Owner retains the original prefix; nested prefixes can be explicitly qualified. */
export function parsePerformanceShortName(input: string): PerformanceShortName {
  const value = performanceKey(input);
  const at = value.indexOf('@');
  if (at !== value.lastIndexOf('@')) throw new Error('Multiple performance namespaces');
  const namespace = at < 0 ? undefined : packageId(value.slice(0, at));
  const local = at < 0 ? value : value.slice(at + 1);
  const colon = local.indexOf(':');
  if (colon !== local.lastIndexOf(':')) throw new Error('Multiple performance owners');
  const owner = colon < 0 ? undefined : packagePath(local.slice(0, colon));
  const name = performanceKey(colon < 0 ? local : local.slice(colon + 1));
  if (/[\\/@:]/.test(name)) throw new Error('Invalid performance short name');
  return { namespace, owner, name };
}
