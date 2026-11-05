import type { ArtifactCompatibilityAdapter, CompatibilityOutcome } from '../compatibility/types';

/** Independent artifact epoch; deliberately unrelated to legacy performanceProfiles v1. */
export const PERFORMANCE_ANNOTATION_SCHEMA_VERSION = 1 as const;
export type PerformanceAnnotationResource =
  | { readonly kind: 'modelEntry'; readonly model: string; readonly key: string }
  | { readonly kind: 'externalFile'; readonly file: string };
export interface PerformanceAnnotation {
  readonly id: string;
  readonly kind: 'motion' | 'expression';
  readonly resource: PerformanceAnnotationResource;
  readonly description: string;
  readonly resourceNamespace?: string;
}
export interface PerformanceAnnotationDocument {
  readonly schemaVersion: typeof PERFORMANCE_ANNOTATION_SCHEMA_VERSION;
  readonly id: string;
  readonly name: string;
  readonly annotations: readonly PerformanceAnnotation[];
}
export interface PerformanceAnnotationSource {
  readonly document: PerformanceAnnotationDocument;
  readonly scope: 'project' | 'template';
  readonly templateId?: string;
  readonly namespace?: string;
}

type JsonRecord = Record<string, unknown>;
function record(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('标注必须是 JSON 对象。');
  return value as JsonRecord;
}
function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}不能为空。`);
  return value;
}
export function assertStablePerformanceReference(value: string): string {
  if (value !== value.trim() || /^(?:[A-Za-z]:|\/|file:|https?:|data:)/i.test(value) || value.includes('\\') || value.split('/').includes('..')) {
    throw new Error('资源身份必须使用项目相对引用或 @mount 稳定引用。');
  }
  return string(value, '资源引用');
}
class UnsupportedAnnotation extends Error {}
function projection(input: unknown): PerformanceAnnotationDocument {
  const source = record(input);
  if (typeof source.schemaVersion !== 'number' || !Number.isInteger(source.schemaVersion) || source.schemaVersion < 1) {
    throw new Error('标注 schemaVersion 必须为正整数。');
  }
  if (source.schemaVersion !== 1) throw new UnsupportedAnnotation('不支持此标注版本。');
  if (!Array.isArray(source.annotations)) throw new Error('annotations 必须是数组。');
  const ids = new Set<string>();
  const annotations = source.annotations.map((raw): PerformanceAnnotation => {
    const item = record(raw);
    const resource = record(item.resource);
    if (typeof item.kind !== 'string' || typeof resource.kind !== 'string') throw new Error('标注类型和来源必须是字符串。');
    if (item.kind !== 'motion' && item.kind !== 'expression') throw new UnsupportedAnnotation('不支持此标注资源类型。');
    if (resource.kind !== 'modelEntry' && resource.kind !== 'externalFile') throw new UnsupportedAnnotation('不支持此标注来源。');
    const id = string(item.id, '标注 ID');
    if (ids.has(id)) throw new Error(`重复标注 ID：${id}`);
    ids.add(id);
    return { id, kind: item.kind, resource: resource.kind === 'modelEntry'
      ? { kind: 'modelEntry', model: assertStablePerformanceReference(string(resource.model, '模型引用')), key: string(resource.key, '原始 key') }
      : { kind: 'externalFile', file: assertStablePerformanceReference(string(resource.file, '文件引用')) },
      description: string(item.description, '说明'),
      ...(item.resourceNamespace !== undefined ? { resourceNamespace: string(item.resourceNamespace, '资源 namespace') } : {}) };
  });
  return { schemaVersion: 1, id: string(source.id, '文档 ID'), name: string(source.name, '文档名称'), annotations };
}

/** Retains the complete source; typed edits reconcile by stable entity ID. */
export class CompatiblePerformanceAnnotationSession {
  private readonly source: JsonRecord;
  readonly document: PerformanceAnnotationDocument;
  constructor(input: unknown) {
    this.document = projection(input);
    this.source = structuredClone(record(input));
  }
  serialize(document: PerformanceAnnotationDocument = this.document): JsonRecord {
    const next = projection(document);
    const previous = new Map((this.source.annotations as unknown[]).map(raw => {
      const item = record(raw); return [item.id, item] as const;
    }));
    return { ...structuredClone(this.source), ...next, annotations: next.annotations.map(item => {
      const old = previous.get(item.id);
      const oldResource = old ? record(old.resource) : undefined;
      const sameFamily = old?.kind === item.kind && oldResource?.kind === item.resource.kind;
      const merged = { ...(sameFamily ? structuredClone(old) : {}), ...item,
        resource: { ...(sameFamily ? structuredClone(oldResource) : {}), ...item.resource } };
      if (item.resourceNamespace === undefined) delete merged.resourceNamespace;
      return merged;
    }) };
  }
}
export const performanceAnnotationCompatibilityAdapter: ArtifactCompatibilityAdapter<unknown, PerformanceAnnotationDocument, CompatiblePerformanceAnnotationSession> = {
  artifactKind: 'performance-annotations', migrationPolicy: 'automatic',
  inspect(input): CompatibilityOutcome<CompatiblePerformanceAnnotationSession> {
    try { return { status: 'ready', session: new CompatiblePerformanceAnnotationSession(input) }; }
    catch (error) { return { status: error instanceof UnsupportedAnnotation ? 'incompatible' : 'invalid', issue: {
      code: error instanceof UnsupportedAnnotation ? 'unsupported_annotation_contract' : 'invalid_annotation',
      message: error instanceof Error ? error.message : String(error),
    } }; }
  },
  serialize: session => session.serialize(),
};
export function parsePerformanceAnnotationDocument(input: unknown): PerformanceAnnotationDocument {
  const result = performanceAnnotationCompatibilityAdapter.inspect(input);
  if (result.status !== 'ready') throw new Error(result.status === 'migration_required' ? '标注需要迁移。' : result.issue.message);
  return result.session.document;
}
export function performanceAnnotationIdentity(kind: PerformanceAnnotation['kind'], resource: PerformanceAnnotationResource): string {
  return JSON.stringify(resource.kind === 'modelEntry' ? [kind, resource.kind, resource.model, resource.key] : [kind, resource.kind, resource.file]);
}
