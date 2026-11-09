import type { PerformanceItem } from '../../ui/live2d/performanceBrowserModel';
import { assertStablePerformanceReference, performanceAnnotationIdentity, type PerformanceAnnotation } from './PerformanceAnnotations';
import type { PerformancePackageReadSession, PerformancePackageService } from './PerformancePackageService';
import type { TemplatePerformanceProfileAuthoringService } from '../template-package/TemplatePerformanceProfileAuthoring';

export type DescriptionTarget =
  | { kind: 'package'; packageId: string; entryId: string }
  | { kind: 'annotation'; resourceKind: 'motion' | 'expression'; resource: PerformanceAnnotation['resource'] };

/** Use original resource identity, never a contextual short name, for annotations. */
export function resolveDescriptionTarget(item: PerformanceItem, session: PerformancePackageReadSession): DescriptionTarget | null {
  if (item.namespace) {
    const manifest = session.manifests.find(candidate => candidate.template.id === item.namespace);
    const entries = manifest?.performanceResources?.entries.filter(candidate => candidate.kind === item.kind && (item.packageEntry ? candidate.id === item.packageEntry.id : candidate.sourceKey === item.sourceKey)) ?? [];
    const entry = entries.length === 1 ? entries[0] : undefined;
    return entry ? { kind: 'package', packageId: item.namespace, entryId: entry.id } : null;
  }
  try { assertStablePerformanceReference(item.external?.identity.reference ?? item.model); } catch { return null; }
  return { kind: 'annotation', resourceKind: item.kind, resource: item.external
    ? { kind: 'externalFile', file: item.external.identity.reference }
    : { kind: 'modelEntry', model: item.model, key: item.sourceKey ?? item.key } };
}

/** A rejected edit must not poison subsequent writes. Read each document inside the queue. */
export class PerformanceDescriptionEditor {
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly packages: PerformancePackageService,
    private readonly annotations: TemplatePerformanceProfileAuthoringService,
  ) {}

  write(target: DescriptionTarget, text: string): Promise<void> {
    const result = this.queue.then(() => this.persist(target, text.trim()));
    this.queue = result.catch(() => {});
    return result;
  }

  private async persist(target: DescriptionTarget, text: string): Promise<void> {
    if (target.kind === 'package') {
      await this.packages.writeDescriptions(target.packageId, { [target.entryId]: text });
      return;
    }
    if (!this.annotations.canSaveProjectAnnotations()) throw new Error('打开项目后可编辑说明。');
    const identity = performanceAnnotationIdentity(target.resourceKind, target.resource);
    const matches = (annotation: PerformanceAnnotation) => performanceAnnotationIdentity(annotation.kind, annotation.resource) === identity;
    const projects = this.annotations.listAnnotationTargets().filter(document => document.scope === 'project');
    const existing = projects.find(document => document.document.annotations.some(matches)) ?? projects[0];
    if (!existing && !text) return;
    const source = existing ?? this.annotations.createAnnotationDraft('project');
    const annotation = source.document.annotations.find(matches);
    const remaining = source.document.annotations.filter(item => !matches(item));
    await this.annotations.saveAnnotations({
      draft: { ...source, document: { ...source.document, annotations: text
        ? [...remaining, { ...annotation, id: annotation?.id ?? `annotation.${crypto.randomUUID()}`, kind: target.resourceKind, resource: target.resource, description: text }]
        : remaining } },
      ...(existing ? { originalTemplateId: existing.templateId, sourceDocument: existing.document } : {}),
    });
  }
}
