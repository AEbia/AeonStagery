import type { IFileAccess } from '../io/IFileAccess';
import { parseTemplatePackageManifest, type TemplatePackageManifest } from '../template-package/TemplatePackageManifest';
import { Live2DPerformanceSourceReader } from './Live2DPerformanceSourceReader';
import type { Live2DPerformanceSource } from './Live2DPerformanceSources';
import { performanceFileDigest, preparePackageFile } from './PerformancePackageFiles';
import { packageId, packageString, parsePerformancePackageRoles, type PerformanceKind, type PerformancePackageEntry, type PerformancePackageFile, type PerformancePackageRole } from './PerformancePackage';

export interface PerformancePackageDraftEntry {
  readonly id: string;
  readonly kind: PerformanceKind;
  readonly sourceKey: string;
  readonly owner?: string;
  readonly description?: string;
  readonly source: { readonly kind: 'model'; readonly model: string; readonly resourceId: string }
    | { readonly kind: 'package'; readonly entryId: string };
}

export interface PerformancePackageDraft {
  readonly id: string;
  readonly name: string;
  readonly roles: readonly PerformancePackageRole[];
  readonly entries: readonly PerformancePackageDraftEntry[];
  /** Reject a stale editor instead of overwriting a newer adopted generation. */
  readonly baseManifest?: string;
}

export function modelPerformanceSourceId(source: Live2DPerformanceSource): string {
  return JSON.stringify([source.identity.kind, source.identity.key, source.modelSource.composition]);
}

/** Read old packages without changing their public entries or short-name semantics. */
export function performancePackageRoles(manifest: TemplatePackageManifest): readonly PerformancePackageRole[] {
  const roles = new Map((manifest.performanceResources?.roles ?? []).map(role => [role.name, role]));
  for (const entry of manifest.performanceResources?.entries ?? []) {
    const name = entry.owner ?? '';
    if (!roles.has(name)) roles.set(name, { name });
  }
  return [...roles.values()];
}

export function performancePackageDraft(manifest: TemplatePackageManifest, reference: string): PerformancePackageDraft {
  return {
    id: manifest.template.id, name: manifest.template.name,
    roles: performancePackageRoles(manifest), baseManifest: reference,
    entries: (manifest.performanceResources?.entries ?? []).map(entry => ({
      id: entry.id, kind: entry.kind, sourceKey: entry.sourceKey, owner: entry.owner, description: entry.description,
      source: { kind: 'package', entryId: entry.id },
    })),
  };
}

/** Build one immutable generation. Its caller publishes it only after every selection succeeds. */
export async function writeAuthoredPerformancePackage(input: PerformancePackageDraft, options: {
  files: IFileAccess;
  destination: string;
  resolveForRead: (reference: string) => Promise<string>;
  previous?: TemplatePackageManifest;
  resolveExisting: (relative: string) => Promise<string>;
  version?: string;
  omitPerformanceProfiles?: boolean;
}): Promise<TemplatePackageManifest> {
  packageId(input.id);
  if (!input.name.trim()) throw new Error('请填写动作包名称。');
  const name = packageString(input.name.trim());
  const roles = parsePerformancePackageRoles(input.roles.filter(role => role.name !== ''));
  if (!roles.length && !input.entries.length) throw new Error('请先创建一个角色或添加动作，再保存动作包。');
  const names = new Set<string>();
  for (const entry of input.entries) {
    const owner = entry.owner || undefined;
    if (owner && !roles.some(role => role.name === owner)) throw new Error('动作所属角色已变更，请重新选择。');
    const identity = JSON.stringify([owner, entry.kind, entry.sourceKey.split('/').at(-1)]);
    if (names.has(identity)) throw new Error('同一角色中有同名动作或表情，请移除重复项后保存。');
    names.add(identity);
  }
  const { files } = options;
  const samePath = async (left: string, right: string): Promise<boolean> => {
    const normalize = (value: string) => value.replace(/\\/g, '/');
    if (normalize(left) === normalize(right)) return true;
    if (!files.realpath) return false;
    const [resolvedLeft, resolvedRight] = await Promise.all([
      files.realpath(left).catch(() => left),
      files.realpath(right).catch(() => right),
    ]);
    return normalize(resolvedLeft) === normalize(resolvedRight);
  };
  const reader = new Live2DPerformanceSourceReader(files, options.resolveForRead);
  const sources = new Map<string, Promise<ReadonlyMap<string, Live2DPerformanceSource>>>();
  const readSource = (model: string) => {
    let pending = sources.get(model);
    if (!pending) {
      pending = reader.read(model).then(result => {
        if (result.status !== 'ready') throw new Error('无法读取来源模型，请重新选择模型后再保存。');
        return new Map(result.entries.map(entry => [modelPerformanceSourceId(entry), entry]));
      });
      sources.set(model, pending);
    }
    return pending;
  };
  const stored = new Map<string, Promise<PerformancePackageFile>>();
  const blobs = new Set<string>();
  const pendingWrites: (
    | { readonly kind: 'blob'; readonly destination: string; readonly bytes: Uint8Array; readonly text: string }
    | { readonly kind: 'copy'; readonly source: string; readonly destination: string }
  )[] = [];
  const store = (reference: string, kind: PerformanceKind, existing = false) => {
    const identity = JSON.stringify([reference, kind, existing]);
    let pending = stored.get(identity);
    if (!pending) {
      pending = (async () => {
        const path = await (existing ? options.resolveExisting(reference) : options.resolveForRead(reference));
        const rawBytes = files.readBinaryFile ? new Uint8Array((await files.readBinaryFile(path)).data)
          : new TextEncoder().encode((await files.readFile(path)).data);
        const { metadata, bytes, text, normalized } = preparePackageFile(rawBytes, kind, reference);
        const suffix = { 'cubism2-motion': 'mtn', 'cubism3-motion': 'motion3.json', 'cubism2-expression': 'exp.json', 'cubism3-expression': 'exp3.json' }[metadata.format];
        const file = `resources/${await performanceFileDigest(bytes)}.${suffix}`;
        if (!blobs.has(file)) {
          const destination = await files.join(options.destination, file);
          if (!(existing && !normalized && await samePath(path, destination))) {
            pendingWrites.push({ kind: 'blob', destination, bytes, text });
          }
          blobs.add(file);
        }
        return { file, format: metadata.format, parameterIds: metadata.parameterIds,
          ...(metadata.durationSeconds !== undefined ? { durationSeconds: metadata.durationSeconds } : {}),
          ...(metadata.fadeInSeconds !== undefined ? { fadeInSeconds: metadata.fadeInSeconds } : {}),
          ...(metadata.fadeOutSeconds !== undefined ? { fadeOutSeconds: metadata.fadeOutSeconds } : {}),
        };
      })();
      stored.set(identity, pending);
    }
    return pending;
  };
  const entries: PerformancePackageEntry[] = [];
  for (const selected of input.entries) {
    try {
      let original: PerformancePackageEntry | undefined;
      const variants: PerformancePackageFile[] = [];
      if (selected.source.kind === 'package') {
        const entryId = selected.source.entryId;
        original = options.previous?.performanceResources?.entries.find(entry => entry.id === entryId);
        if (!original || original.sourceKey !== selected.sourceKey || original.kind !== selected.kind) throw new Error('原动作包内容有变动，请重新打开动作包。');
        for (const file of original.files) {
          const actual = await store(file.file, original.kind, true);
          if (actual.format !== file.format || JSON.stringify(actual.parameterIds) !== JSON.stringify(file.parameterIds) || actual.durationSeconds !== file.durationSeconds) throw new Error('动作或表情文件有变动，请重新导入。');
          variants.push({ ...file, file: actual.file });
        }
      } else {
        const source = (await readSource(selected.source.model)).get(selected.source.resourceId);
        if (!source || source.identity.key !== selected.sourceKey || source.identity.kind !== selected.kind) throw new Error('模型里的动作或表情有变动，请重新选择。');
        for (const declaration of source.declarations) {
          if (!declaration.file) throw new Error('模型里缺少这项对应的文件记录，请移除它或修复模型配置。');
          const file = await store(declaration.file.reference, selected.kind);
          variants.push({ ...file,
            ...(declaration.fadeInSeconds !== undefined ? { fadeInSeconds: declaration.fadeInSeconds } : {}),
            ...(declaration.fadeOutSeconds !== undefined ? { fadeOutSeconds: declaration.fadeOutSeconds } : {}),
          });
        }
      }
      const entry: Record<string, unknown> = {
        ...original,
        id: selected.id,
        kind: selected.kind,
        sourceKey: selected.sourceKey,
        name: selected.sourceKey.slice(selected.sourceKey.lastIndexOf('/') + 1),
        files: variants,
      };
      // Clearing optional fields deletes prior values instead of resurrecting them from `original`.
      delete entry.owner;
      delete entry.description;
      if (selected.owner) entry.owner = selected.owner;
      if (selected.description !== undefined && selected.description !== '') entry.description = selected.description;
      entries.push(entry as unknown as PerformancePackageEntry);
    } catch (cause) {
      throw new Error(`${selected.sourceKey}：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  const performancePaths = new Set(options.previous?.performanceResources?.entries.flatMap(entry => entry.files.map(file => file.file)) ?? []);
  const retainedAssets = (options.previous?.assets?.index ?? []).filter(asset => !performancePaths.has(asset.path));
  for (const asset of retainedAssets) {
    const source = await options.resolveExisting(asset.path);
    const target = await files.join(options.destination, asset.path);
    if (await samePath(source, target)) continue;
    pendingWrites.push({ kind: 'copy', source, destination: target });
  }
  const base = options.previous ? { ...options.previous } : undefined;
  if (base && options.omitPerformanceProfiles) delete base.performanceProfiles;
  const manifest = parseTemplatePackageManifest({
    ...base, manifestSchemaVersion: 2,
    template: { ...options.previous?.template, id: input.id, name,
      version: options.version ?? options.previous?.template.version ?? '1.0.0', compatibility: options.previous?.template.compatibility ?? { sceneSchemaVersion: 5 } },
    assets: { ...options.previous?.assets, index: [...retainedAssets, ...[...blobs].sort().map(file => ({ id: file, path: file }))] },
    performanceResources: { ...options.previous?.performanceResources, schemaVersion: 1, roles, entries },
  });
  for (const write of pendingWrites) {
    await files.ensureDir(await files.dirname(write.destination));
    if (write.kind === 'blob') {
      if (files.writeBinaryFile) await files.writeBinaryFile(write.destination, write.bytes.slice().buffer);
      else await files.writeFile(write.destination, write.text);
    } else {
      await files.copyFile(write.source, write.destination);
    }
  }
  return manifest;
}
