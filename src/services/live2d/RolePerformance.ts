import { assertStablePerformanceReference } from './PerformanceAnnotations';
import { packageRecord, packageString, type PerformanceKind } from './PerformancePackage';
import type { PerformancePackageReadSession } from './PerformancePackageService';

/** Authoring intent, scoped to a stable scene character. Scene outputs keep resource keys. */
export interface RolePerformance {
  readonly id: string;
  readonly characterId: string;
  readonly name: string;
  readonly description: string;
  readonly kind: PerformanceKind;
  readonly bindings: readonly RolePerformanceBinding[];
}
export interface RolePerformanceBinding {
  readonly model: string;
  readonly fingerprint?: string;
  readonly reviewed?: boolean;
  readonly resource: { readonly kind: 'native'; readonly key: string }
    | { readonly kind: 'package'; readonly packageId: string; readonly entryId: string };
}
export function parseRolePerformances(value: unknown): readonly RolePerformance[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('角色表演配置格式错误。');
  const ids = new Set<string>();
  const mapped = new Set<string>();
  return value.map(raw => {
    const item = packageRecord(raw);
    const id = packageString(item.id);
    const characterId = packageString(item.characterId);
    if (ids.has(id)) throw new Error('角色表演身份重复。');
    ids.add(id);
    if (item.kind !== 'motion' && item.kind !== 'expression') throw new Error('角色表演类型错误。');
    if (!Array.isArray(item.bindings)) throw new Error('角色表演缺少模型对应。');
    const models = new Set<string>();
    const bindings = item.bindings.map((raw): RolePerformanceBinding => {
      const binding = packageRecord(raw), resource = packageRecord(binding.resource);
      if (binding.fingerprint !== undefined) packageString(binding.fingerprint);
      if (binding.reviewed !== undefined && typeof binding.reviewed !== 'boolean') throw new Error('表演确认状态格式错误。');
      const model = assertStablePerformanceReference(packageString(binding.model));
      if (models.has(model)) throw new Error('同一表演在每个模型上只能对应一个资源。');
      models.add(model);
      if (resource.kind !== 'native' && resource.kind !== 'package') throw new Error('角色表演资源类型错误。');
      if (resource.kind === 'native' && (typeof resource.key !== 'string' || !resource.key.trim())) throw new Error('原始资源名称不能为空。');
      return { ...binding, model, resource: resource.kind === 'native'
        ? { ...resource, kind: 'native', key: resource.key as string }
        : { ...resource, kind: 'package', packageId: packageString(resource.packageId), entryId: packageString(resource.entryId) } };
    });
    for (const binding of bindings) {
      const resource = binding.resource;
      const key = JSON.stringify([characterId, item.kind, binding.model, resource.kind,
        ...(resource.kind === 'native' ? [resource.key] : [resource.packageId, resource.entryId])]);
      if (mapped.has(key)) throw new Error('此角色已将该模型资源用于另一条表演，请编辑已有对应。');
      mapped.add(key);
    }
    return { ...item, id, characterId, name: packageString(item.name), description: packageString(item.description), kind: item.kind, bindings };
  });
}
export function roleBindingKey(binding: RolePerformanceBinding, session: PerformancePackageReadSession): string | undefined {
  const resource = binding.resource;
  if (resource.kind === 'native') return resource.key;
  const entry = session.manifests.find(item => item.template.id === resource.packageId)?.performanceResources?.entries.find(item => item.id === resource.entryId);
  return entry ? `${resource.packageId}@${entry.owner ? `${entry.owner}:` : ''}${entry.name}` : undefined;
}
