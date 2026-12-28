import { parseRolePerformances, roleBindingKey, type RolePerformanceBinding, type RolePerformance } from './RolePerformance';
import { writeAuthoredPerformancePackage, type PerformancePackageDraft } from './PerformancePackageAuthoring';
import { performanceFileDigest as digest, preparePackageFile, type PreparedPackageFile } from './PerformancePackageFiles';
import { writePerformancePackageArchive } from './PerformancePackageArchive';
import { gt, inc, valid } from 'semver';
import type { IFileAccess } from '../io/IFileAccess';
import type { ITemplatePackageCatalog } from '../template-package/TemplatePackageCatalog';
import { parseTemplatePackageManifest, type TemplatePackageManifest } from '../template-package/TemplatePackageManifest';
import { Live2DPerformanceSourceReader } from './Live2DPerformanceSourceReader';
import { readLive2DPerformanceFileMetadata } from './Live2DPerformanceFileMetadata';
import type { Live2DPerformanceReadResult } from './Live2DPerformanceSources';
import { packageId, packagePath, packageRecord, packageString, parsePerformanceShortName, type PerformanceKind, type PerformancePackageEntry, type PerformancePackageFile } from './PerformancePackage';

export interface AdoptedPerformancePackage {
  readonly id: string;
  readonly version: string;
  readonly manifest: string;
  /** Explicit project edits pin this generation until the author chooses an update. */
  readonly edited?: boolean;
  readonly previous?: { readonly version: string; readonly manifest: string };
}
export interface ProjectPerformancePackages {
  readonly schemaVersion: 1;
  /** Project-local adopted copies for portable playback. */
  readonly packages: readonly AdoptedPerformancePackage[];
  /** Optional explicit priority order across adopted and shared library packages. */
  readonly packageOrder?: readonly string[];
  /** Shared library package IDs explicitly disabled for this project. */
  readonly disabledPackageIds?: readonly string[];
  readonly modelOwners: Readonly<Record<string, string>>;
  readonly rolePerformances?: readonly RolePerformance[];
}
export interface ActivePerformancePackage {
  readonly id: string;
  readonly version: string;
  readonly scope: 'project' | 'library';
  /** Project-relative package directory for 'project', or absolute package root for 'library'. */
  readonly root: string;
  /** Project-relative manifest path for 'project', or absolute manifest path for 'library'. */
  readonly manifestPath: string;
  /** Optimistic concurrency token matching draft.baseManifest. */
  readonly revision: string;
  readonly manifest: TemplatePackageManifest;
  readonly adopted?: AdoptedPerformancePackage;
}
export interface DisabledLibraryPerformancePackage {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly root: string;
  readonly entryCount: number;
}
export interface PerformancePackageDiagnostic {
  readonly code: 'missing-file' | 'invalid-file' | 'update-failed';
  readonly key: string;
  readonly message: string;
}
export type PerformancePackageSelection = {
  readonly kind: PerformanceKind;
  readonly model: string;
  readonly key: string;
  readonly sourceKey: string;
  readonly namespace?: string;
  readonly packageName?: string;
  readonly description?: string;
  readonly file: PerformancePackageFile;
  readonly reference: string;
  readonly runtimeFamily: 'cubism2' | 'cubism3-plus';
} & (
  | {
      readonly external: true;
      readonly entryId: string;
      readonly packageScope?: 'project' | 'library';
      readonly packageRoot?: string;
      readonly packageVersion?: string;
    }
  | { readonly external: false }
);
export interface PerformancePackageCapability {
  readonly kind: PerformanceKind;
  readonly key: string;
  readonly sourceKey: string;
  readonly model: string;
  readonly namespace: string;
  /** Human-readable package display name from manifest.template.name. */
  readonly packageName?: string;
  /** Assigned role, independent of the original SDK key prefix. */
  readonly owner?: string;
  readonly runtimeFamily?: 'cubism2' | 'cubism3-plus';
  readonly parameterIds?: readonly string[];
  readonly description?: string;
}
export class PerformancePackageResolutionError extends Error {
  constructor(readonly code: 'not-found' | 'ambiguous' | 'incompatible' | 'model-unavailable' | 'stale-session', message: string, readonly candidates: readonly string[] = []) {
    super(message);
    this.name = 'PerformancePackageResolutionError';
  }
}

const STATE = 'template/performance-packages.json';
const LIBRARY_ORDER_FILE = 'performance-package-order.json';
const EMPTY: ProjectPerformancePackages = { schemaVersion: 1, packages: [], modelOwners: {} };
type PackageOptions = {
  readonly getProjectRoot: () => string | null;
  readonly getLibraryRoot?: () => Promise<string | null>;
  readonly resolveForRead: (reference: string) => Promise<string>;
  readonly catalog?: Pick<ITemplatePackageCatalog, 'getPackages' | 'refresh'>;
  readonly onChanged?: () => void | Promise<void>;
};
interface LibraryPackageCandidate {
  readonly id: string;
  readonly version: string;
  readonly root: string;
  readonly manifestPath: string;
  readonly revision: string;
  readonly manifest: TemplatePackageManifest;
  readonly inUserLibrary: boolean;
}
export interface PerformancePackageReadSession {
  readonly state: ProjectPerformancePackages;
  /** Effective ordered packages visible to this project (adopted + enabled shared library). */
  readonly packages?: readonly ActivePerformancePackage[];
  readonly manifests: readonly TemplatePackageManifest[];
  readonly disabledLibraryPackages?: readonly DisabledLibraryPerformancePackage[];
  readonly diagnostics: readonly PerformancePackageDiagnostic[];
  readonly models: Map<string, Promise<Live2DPerformanceReadResult>>;
  readonly projectRoot: string | null;
}

/** Creation, shared cross-project storage, project materialization and deterministic short-name lookup share one contract. */
export class PerformancePackageService {
  private revision = 0;
  private listeners = new Set<() => void>();
  private updateDiagnostics: readonly PerformancePackageDiagnostic[] = [];
  private refreshFailure: PerformancePackageDiagnostic | null = null;
  private lastLibrarySignature = '[]';
  private libraryOrderCache: string[] = [];
  getRevision = () => this.revision;
  getUpdateDiagnostics = () => this.refreshFailure ? [...this.updateDiagnostics, this.refreshFailure] : this.updateDiagnostics;
  get supportsSharedLibrary(): boolean { return Boolean(this.options.getLibraryRoot); }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish() { this.revision++; for (const listener of this.listeners) listener(); }
  private async changed() { this.publish(); await this.options.onChanged?.(); }
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly files: IFileAccess, private readonly options: PackageOptions) {}

  /** Save the entire editor draft to the shared library (or project-local fallback when no library root is configured). */
  async savePackage(input: PerformancePackageDraft): Promise<TemplatePackageManifest> {
    const libraryRoot = await this.options.getLibraryRoot?.() ?? null;
    if (!libraryRoot) {
      let saved: TemplatePackageManifest | undefined;
      await this.mutate(async (state, root) => {
        const adopted = state.packages.find(item => item.id === input.id);
        if ((adopted?.manifest ?? undefined) !== input.baseManifest) throw new Error('这个动作包刚在别处更新过，请重新打开再改，当前草稿会先保留。');
        const previous = adopted ? parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.projectPath(adopted.manifest, root))).data)) : undefined;
        const relative = `template/performance-packages/${packageId(input.id)}/${previous?.template.version ?? '1.0.0'}-${crypto.randomUUID()}`;
        const previousRoot = adopted ? await this.files.dirname(await this.projectPath(adopted.manifest, root)) : '';
        const manifest = await writeAuthoredPerformancePackage(input, {
          files: this.files, destination: await this.projectPath(relative, root), previous,
          resolveForRead: this.options.resolveForRead,
          resolveExisting: path => this.contained(previousRoot, path),
        });
        if (root !== this.options.getProjectRoot()) throw new Error('当前项目已切换，草稿未保存。请回到原项目后重试。');
        const reference = `${relative}/manifest.v2.json`;
        await this.atomicJson(await this.projectPath(reference, root), manifest);
        const next: AdoptedPerformancePackage = { ...adopted, id: input.id, version: manifest.template.version, manifest: reference, edited: true,
          ...(adopted ? { previous: { version: adopted.version, manifest: adopted.manifest } } : {}),
        };
        saved = manifest;
        return { ...state, packages: adopted ? state.packages.map(item => item.id === input.id ? next : item) : [...state.packages, next] };
      });
      if (!saved) throw new Error('动作包保存失败，草稿已保留。');
      return saved;
    }

    let saved: TemplatePackageManifest | undefined;
    await this.serial(async () => {
      const id = packageId(input.id);
      const projectRoot = this.options.getProjectRoot();
      const projectState = projectRoot ? await this.readState(projectRoot) : null;
      const adopted = projectState?.packages.find(item => item.id === id);
      const library = await this.collectLibraryPackages(libraryRoot);
      const existingLibrary = library.byId.get(id);
      let previous: TemplatePackageManifest | undefined;
      let previousRoot = '';
      if (adopted && projectRoot) {
        if (adopted.manifest !== input.baseManifest) throw new Error('这个动作包刚在别处更新过，请重新打开再改，当前草稿会先保留。');
        const adoptedManifestPath = await this.projectPath(adopted.manifest, projectRoot);
        previous = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(adoptedManifestPath)).data));
        previousRoot = await this.files.dirname(adoptedManifestPath);
      } else if (existingLibrary) {
        if (existingLibrary.revision !== input.baseManifest) throw new Error('这个动作包刚在别处更新过，请重新打开再改，当前草稿会先保留。');
        previous = existingLibrary.manifest;
        previousRoot = existingLibrary.root;
      } else if (input.baseManifest !== undefined) {
        throw new Error('这个动作包刚在别处更新过，请重新打开再改，当前草稿会先保留。');
      }

      const version = previous || existingLibrary
        ? this.nextLibraryVersion([previous?.template.version, existingLibrary?.manifest.template.version])
        : '1.0.0';
      const destination = await this.files.join(libraryRoot, 'templates', id);
      const manifest = await writeAuthoredPerformancePackage(input, {
        files: this.files,
        destination,
        previous,
        version,
        resolveForRead: this.options.resolveForRead,
        resolveExisting: path => this.contained(previousRoot, path),
      });
      const manifestPath = await this.files.join(destination, 'manifest.v2.json');
      await this.atomicJson(manifestPath, manifest);
      await this.recordLibraryOrder(libraryRoot, id);

      if (projectRoot && adopted && projectRoot === this.options.getProjectRoot()) {
        const copied = await this.copyPackage(destination, projectRoot);
        const { edited: _edited, ...restAdopted } = adopted;
        const nextAdopted: AdoptedPerformancePackage = {
          ...restAdopted,
          ...copied,
          previous: { version: adopted.version, manifest: adopted.manifest },
        };
        const { disabledPackageIds: existingDisabled, ...restState } = projectState!;
        const disabledPackageIds = existingDisabled?.filter(item => item !== id);
        const nextState: ProjectPerformancePackages = {
          ...restState,
          packages: projectState!.packages.map(item => item.id === id ? nextAdopted : item),
          ...(disabledPackageIds?.length ? { disabledPackageIds } : {}),
        };
        await this.atomicJson(await this.projectPath(STATE, projectRoot), nextState);
      }

      const updatedLibrary = await this.collectLibraryPackages(libraryRoot);
      const activeProject = this.options.getProjectRoot();
      const activeState = await this.readState(activeProject);
      this.lastLibrarySignature = this.computeLibrarySignature(updatedLibrary.ordered, activeState);
      saved = manifest;
    });
    if (!saved) throw new Error('动作包保存失败，草稿已保留。');
    await this.options.catalog?.refresh();
    await this.changed();
    return saved;
  }

  /** Import a directory package into the shared library (or active project when no library root is configured). */
  async importPackage(packageRoot: string): Promise<TemplatePackageManifest> {
    const libraryRoot = await this.options.getLibraryRoot?.() ?? null;
    if (!libraryRoot) {
      const state = await this.adopt(packageRoot);
      const root = this.requireProjectRoot();
      const sourceManifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.files.join(packageRoot, 'manifest.v2.json'))).data));
      const adopted = state.packages.find(item => item.id === sourceManifest.template.id);
      if (!adopted) throw new Error('动作包导入失败。');
      return parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.projectPath(adopted.manifest, root))).data));
    }

    let imported: TemplatePackageManifest | undefined;
    await this.serial(async () => {
      const sourceManifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.files.join(packageRoot, 'manifest.v2.json'))).data));
      const id = packageId(sourceManifest.template.id);
      if (!valid(sourceManifest.template.version) || !sourceManifest.performanceResources) throw new Error('Not a supported performance package');
      const destination = await this.files.join(libraryRoot, 'templates', id);
      const manifest = await this.writeValidatedPackageCopy(packageRoot, destination);
      await this.recordLibraryOrder(libraryRoot, id);

      const projectRoot = this.options.getProjectRoot();
      if (projectRoot) {
        const state = await this.readState(projectRoot);
        const adopted = state.packages.find(item => item.id === id);
        const wasDisabled = state.disabledPackageIds?.includes(id) ?? false;
        if (adopted || wasDisabled) {
          const { disabledPackageIds: existingDisabled, ...restState } = state;
          const disabledPackageIds = existingDisabled?.filter(item => item !== id);
          let packages = state.packages;
          if (adopted) {
            const copied = await this.copyPackage(destination, projectRoot);
            const { edited: _edited, ...restAdopted } = adopted;
            packages = state.packages.map(item => item.id === id ? { ...restAdopted, ...copied, previous: { version: adopted.version, manifest: adopted.manifest } } : item);
          }
          await this.atomicJson(await this.projectPath(STATE, projectRoot), {
            ...restState,
            packages,
            ...(disabledPackageIds?.length ? { disabledPackageIds } : {}),
          });
        }
      }

      const updatedLibrary = await this.collectLibraryPackages(libraryRoot);
      const activeState = await this.readState(this.options.getProjectRoot());
      this.lastLibrarySignature = this.computeLibrarySignature(updatedLibrary.ordered, activeState);
      imported = manifest;
    });
    if (!imported) throw new Error('动作包导入失败。');
    await this.options.catalog?.refresh();
    await this.changed();
    return imported;
  }

  async createFromModel(input: {
    readonly model: string;
    readonly destination: string;
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly descriptions?: Readonly<Record<string, string>>;
    /** Explicit collection identity; original declaration keys remain unchanged. */
    readonly owner?: string;
    readonly resources?: readonly { readonly kind: PerformanceKind; readonly key: string }[];
  }): Promise<{ readonly manifest: TemplatePackageManifest; readonly diagnostics: readonly PerformancePackageDiagnostic[]; readonly uniqueFiles: number }> {
    packageId(input.id);
    if (input.owner !== undefined) {
      try { packagePath(input.owner); } catch { throw new Error('角色名格式有误，请使用完整的角色名称。'); }
      if (/[@:]/.test(input.owner)) throw new Error('角色名不能包含 @ 或 :。');
    }
    if (!valid(input.version)) throw new Error('Package version must be a semantic version');
    const reader = new Live2DPerformanceSourceReader(this.files, this.options.resolveForRead);
    const source = await reader.read(input.model);
    if (source.status !== 'ready') throw new Error(source.diagnostics.map(item => item.message).join('; ') || 'Model is unavailable');
    const requested = input.resources ? new Set(input.resources.map(item => JSON.stringify([item.kind, item.key]))) : null;
    const selected = requested ? source.entries.filter(entry => requested.has(JSON.stringify([entry.identity.kind, entry.identity.key]))) : source.entries;
    const found = new Set(selected.map(entry => JSON.stringify([entry.identity.kind, entry.identity.key])));
    if (requested && (!requested.size || [...requested].some(key => !found.has(key)))) throw new Error('待收录的动作已变更，请刷新后重新选择。');
    if (input.owner !== undefined) {
      const names = new Set<string>();
      for (const entry of selected) {
        const name = `${entry.identity.kind}:${entry.identity.key.split('/').at(-1)}`;
        if (names.has(name)) throw new Error('所选资源包含同名动作，请保留原角色分组或按角色筛选后收录。');
        names.add(name);
      }
    }
    const diagnostics: PerformancePackageDiagnostic[] = [];
    const entries: PerformancePackageEntry[] = [];
    const blobs = new Set<string>();
    for (const resource of selected) {
      const variants: PerformancePackageFile[] = [];
      for (const declaration of resource.declarations) {
        const reference = declaration.file?.reference;
        if (!reference) { diagnostics.push({ code: 'missing-file', key: resource.identity.key, message: 'Declaration has no resource file' }); continue; }
        let bytes: Uint8Array;
        try {
          const path = await this.options.resolveForRead(reference);
          bytes = this.files.readBinaryFile
            ? new Uint8Array((await this.files.readBinaryFile(path)).data)
            : new TextEncoder().encode((await this.files.readFile(path)).data);
        } catch (error) {
          diagnostics.push({ code: 'missing-file', key: resource.identity.key, message: String(error) });
          continue;
        }
        try {
          const { metadata, bytes: preparedBytes, text: preparedText } = preparePackageFile(bytes, resource.identity.kind, reference);
          const suffix = { 'cubism2-motion': 'mtn', 'cubism3-motion': 'motion3.json', 'cubism2-expression': 'exp.json', 'cubism3-expression': 'exp3.json' }[metadata.format];
          const hash = await digest(preparedBytes);
          const file = `resources/${hash}.${suffix}`;
          if (!blobs.has(file)) {
            const destination = await this.files.join(input.destination, file);
            await this.files.ensureDir(await this.files.dirname(destination));
            if (this.files.writeBinaryFile) await this.files.writeBinaryFile(destination, preparedBytes.slice().buffer);
            else await this.files.writeFile(destination, preparedText);
            blobs.add(file);
          }
          variants.push({ file, format: metadata.format, parameterIds: metadata.parameterIds,
            ...(metadata.durationSeconds !== undefined ? { durationSeconds: metadata.durationSeconds } : {}),
            ...((declaration.fadeInSeconds ?? metadata.fadeInSeconds) !== undefined ? { fadeInSeconds: declaration.fadeInSeconds ?? metadata.fadeInSeconds } : {}),
            ...((declaration.fadeOutSeconds ?? metadata.fadeOutSeconds) !== undefined ? { fadeOutSeconds: declaration.fadeOutSeconds ?? metadata.fadeOutSeconds } : {}),
          });
        } catch (error) { diagnostics.push({ code: 'invalid-file', key: resource.identity.key, message: String(error) }); }
      }
      if (!variants.length) continue;
      const sourceKey = resource.identity.key;
      const slash = sourceKey.lastIndexOf('/');
      entries.push({ id: `${resource.identity.kind}:${sourceKey}:${resource.modelSource.composition.map(member => `${member.slot}:${member.index ?? 0}`).join('/')}`,
        kind: resource.identity.kind, name: sourceKey.slice(slash + 1), sourceKey,
        ...(input.owner !== undefined ? { owner: input.owner } : slash >= 0 ? { owner: sourceKey.slice(0, slash) } : {}),
        ...(input.descriptions?.[sourceKey] !== undefined ? { description: input.descriptions[sourceKey] } : {}), files: variants });
    }
    if (input.resources && !entries.length) throw new Error('所选动作没有可读取的文件，未创建动作包。');
    const manifest = parseTemplatePackageManifest({ manifestSchemaVersion: 2,
      template: { id: input.id, name: input.name, version: input.version, compatibility: { sceneSchemaVersion: 5 } },
      assets: { index: [...blobs].sort().map(file => ({ id: file, path: file })) },
      performanceResources: { schemaVersion: 1, entries },
    });
    await this.atomicJson(await this.files.join(input.destination, 'manifest.v2.json'), manifest);
    return { manifest, diagnostics, uniqueFiles: blobs.size };
  }

  async createFromFiles(input: {
    readonly destination: string; readonly id: string; readonly name: string; readonly owner?: string;
    readonly resources: readonly { readonly kind: PerformanceKind; readonly reference: string; readonly description?: string }[];
  }): Promise<{ readonly manifest: TemplatePackageManifest; readonly diagnostics: readonly PerformancePackageDiagnostic[]; readonly uniqueFiles: number }> {
    packageId(input.id);
    if (input.owner) packagePath(input.owner);
    const entries: PerformancePackageEntry[] = [], diagnostics: PerformancePackageDiagnostic[] = [];
    const files = new Set<string>();
    for (const resource of input.resources) {
      try {
        const content = (await this.files.readFile(await this.options.resolveForRead(resource.reference))).data;
        const { metadata, bytes: preparedBytes, text: preparedText } = preparePackageFile(content, resource.kind, resource.reference);
        const suffix = { 'cubism2-motion': 'mtn', 'cubism3-motion': 'motion3.json', 'cubism2-expression': 'exp.json', 'cubism3-expression': 'exp3.json' }[metadata.format];
        const file = `resources/${await digest(preparedBytes)}.${suffix}`;
        const destination = await this.files.join(input.destination, file);
        await this.files.ensureDir(await this.files.dirname(destination));
        await this.files.writeFile(destination, preparedText); files.add(file);
        const name = resource.reference.split(/[\\/]/).at(-1)!.replace(/\.(?:motion3|exp3|exp)\.json$|\.mtn$/i, '');
        entries.push({ id: `${resource.kind}:${resource.reference}`, kind: resource.kind, name, sourceKey: resource.reference,
          ...(input.owner ? { owner: input.owner } : {}), description: resource.description,
          files: [{ ...metadata, file }] });
      } catch (error) { diagnostics.push({ code: 'invalid-file', key: resource.reference, message: String(error) }); }
    }
    if (!entries.length) throw new Error('所选文件均无法读取，未创建动作包。');
    const names = entries.map(entry => `${entry.kind}:${entry.name}`);
    if (new Set(names).size !== names.length) throw new Error('所选文件包含同名资源，请分开收录。');
    const manifest = parseTemplatePackageManifest({ manifestSchemaVersion: 2,
      template: { id: input.id, name: input.name, version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      assets: { index: [...files].map(file => ({ id: file, path: file })) }, performanceResources: { schemaVersion: 1, entries },
    });
    await this.atomicJson(await this.files.join(input.destination, 'manifest.v2.json'), manifest);
    return { manifest, diagnostics, uniqueFiles: files.size };
  }

  /** Stream a community ZIP to the host's file writer; never retain the entire archive. */
  async exportArchive(packageRoot: string, write: (bytes: Uint8Array) => Promise<void>): Promise<void> {
    const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.files.join(packageRoot, 'manifest.v2.json'))).data));
    if (!manifest.performanceResources) throw new Error('Not a performance package');
    const files = new Set([...(manifest.assets?.index ?? []).map(asset => packagePath(asset.path)), ...manifest.performanceResources.entries.flatMap(entry => entry.files.map(file => file.file))]);
    await writePerformancePackageArchive([
      { name: 'manifest.v2.json', read: async () => new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
      ...[...files].sort().map(name => ({ name, read: async () => {
        const path = await this.contained(packageRoot, name);
        return this.files.readBinaryFile ? new Uint8Array((await this.files.readBinaryFile(path)).data) : new TextEncoder().encode((await this.files.readFile(path)).data);
      } })),
    ], write);
  }

  async refreshInstalledPackages(): Promise<boolean> {
    try {
      const previousState = JSON.stringify(await this.readState());
      const previousLibrary = this.lastLibrarySignature;
      const current = await this.createReadSession();
      const currentLibrary = this.sessionLibrarySignature(current);
      const changed = previousState !== JSON.stringify(current.state) || previousLibrary !== currentLibrary;
      if (changed || this.refreshFailure) await this.changed();
      this.lastLibrarySignature = currentLibrary;
      if (this.refreshFailure) { this.refreshFailure = null; this.publish(); }
      return changed;
    } catch (error) {
      this.refreshFailure = { code: 'update-failed', key: '项目动作包', message: String(error) };
      this.publish();
      throw error;
    }
  }

  /** Existing directory packages and imported ZIP packages enter through the same validation. */
  async adopt(packageRoot: string): Promise<ProjectPerformancePackages> {
    return this.mutate(async (state, root) => {
      const adopted = await this.copyPackage(packageRoot, root);
      const packages = [...state.packages];
      const index = packages.findIndex(item => item.id === adopted.id);
      if (index < 0) packages.push(adopted);
      else {
        const { edited: _edited, ...restExisting } = packages[index];
        packages[index] = { ...restExisting, ...adopted, previous: { version: packages[index].version, manifest: packages[index].manifest } };
      }
      const { disabledPackageIds: existingDisabled, ...restState } = state;
      const disabledPackageIds = existingDisabled?.filter(item => item !== adopted.id);
      return {
        ...restState,
        packages: this.sortAdoptedByOrder(packages, state.packageOrder),
        ...(disabledPackageIds?.length ? { disabledPackageIds } : {}),
      };
    });
  }

  /** Lazily materialize an active shared library package into the project so playback stays portable. */
  async ensureAdopted(
    id: string,
    packageRoot: string,
    expectedProjectRoot: string,
  ): Promise<{ readonly adopted: AdoptedPerformancePackage; readonly manifest: TemplatePackageManifest }> {
    return this.serial(async () => {
      if (expectedProjectRoot !== this.options.getProjectRoot()) {
        throw new PerformancePackageResolutionError('stale-session', 'Active project changed during package adoption');
      }
      const state = await this.readState(expectedProjectRoot);
      const existing = state.packages.find(item => item.id === id);
      if (existing) {
        const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.projectPath(existing.manifest, expectedProjectRoot))).data));
        return { adopted: existing, manifest };
      }
      const { adopted, manifest } = await this.copyPackageWithManifest(packageRoot, expectedProjectRoot);
      if (adopted.id !== id) throw new Error(`Expected package ${id}, got ${adopted.id}`);
      const { disabledPackageIds: existingDisabled, ...restState } = state;
      const disabledPackageIds = existingDisabled?.filter(item => item !== id);
      const nextState: ProjectPerformancePackages = {
        ...restState,
        packages: this.sortAdoptedByOrder([...state.packages, adopted], state.packageOrder),
        ...(disabledPackageIds?.length ? { disabledPackageIds } : {}),
      };
      await this.atomicJson(await this.projectPath(STATE, expectedProjectRoot), nextState);
      this.publish();
      return { adopted, manifest };
    });
  }

  async bindModelOwner(model: string, owner: string): Promise<ProjectPerformancePackages> {
    packageString(model);
    const trimmed = owner.trim();
    if (trimmed) {
      packagePath(trimmed);
      if (/[@:]/.test(trimmed)) throw new Error('角色名不能包含 @ 或 :。');
    }
    return this.mutate(async state => {
      const modelOwners = { ...state.modelOwners };
      if (trimmed) modelOwners[model] = trimmed; else delete modelOwners[model];
      return { ...state, modelOwners };
    });
  }

  async saveRolePerformance(performance: RolePerformance): Promise<RolePerformance> {
    const [parsed] = parseRolePerformances([performance]);
    const session = await this.createReadSession();
    const validated = { ...parsed, bindings: await Promise.all(parsed.bindings.map(async binding => ({ ...binding,
      fingerprint: binding.fingerprint ?? await this.fingerprintRoleBinding(binding, parsed.kind, session),
    }))) };
    if (session.projectRoot !== this.options.getProjectRoot()) throw new Error('项目已切换，请在原项目中重新保存表演。');
    await this.mutate(async state => ({ ...state, rolePerformances: parseRolePerformances([
      ...(state.rolePerformances ?? []).filter(item => item.id !== validated.id), validated,
    ]) }));
    return validated;
  }

  async fingerprintRoleBinding(binding: RolePerformanceBinding, kind: PerformanceKind, session: PerformancePackageReadSession): Promise<string> {
    const key = roleBindingKey(binding, session);
    if (!key) throw new Error('对应资源已缺失，请重新选择资源。');
    const selected = await this.resolve(binding.model, kind, key, session);
    const readPath = selected.external && selected.packageScope === 'library' && selected.packageRoot
      ? await this.contained(selected.packageRoot, selected.file.file)
      : await this.options.resolveForRead(selected.reference);
    const content = (await this.files.readFile(readPath)).data;
    return digest(new TextEncoder().encode(JSON.stringify([selected.runtimeFamily, selected.sourceKey, selected.file, content])));
  }

  async removeRolePerformance(id: string): Promise<void> {
    await this.mutate(async state => ({ ...state, rolePerformances: (state.rolePerformances ?? []).filter(item => item.id !== id) }));
  }

  async restorePackage(id: string): Promise<void> {
    await this.mutate(async state => ({ ...state, packages: state.packages.map(item => item.id === id && item.previous
      ? { ...item, ...item.previous, edited: true, previous: { version: item.version, manifest: item.manifest } } : item) }));
  }

  async removePackage(id: string, options?: { readonly disableShared?: boolean }): Promise<void> {
    // Keep immutable generations and explicit relations for recovery/re-adoption.
    await this.mutate(async state => {
      const { packageOrder: existingOrder, disabledPackageIds: existingDisabled, ...restState } = state;
      const packageOrder = existingOrder?.filter(item => item !== id);
      const disabledSet = new Set(existingDisabled ?? []);
      if (options?.disableShared) disabledSet.add(packageId(id));
      else disabledSet.delete(id);
      const disabledPackageIds = [...disabledSet];
      return {
        ...restState,
        packages: state.packages.filter(item => item.id !== id),
        ...(packageOrder?.length ? { packageOrder } : {}),
        ...(disabledPackageIds.length ? { disabledPackageIds } : {}),
      };
    });
  }

  async enablePackage(id: string): Promise<void> {
    const validId = packageId(id);
    await this.mutate(async state => {
      const { disabledPackageIds: existingDisabled, ...restState } = state;
      const disabledPackageIds = existingDisabled?.filter(item => item !== validId);
      return {
        ...restState,
        ...(disabledPackageIds?.length ? { disabledPackageIds } : {}),
      };
    });
  }

  async setPackageOrder(ids: readonly string[]): Promise<ProjectPerformancePackages> {
    const projectRoot = this.options.getProjectRoot();
    if (!projectRoot) {
      const libraryRoot = await this.options.getLibraryRoot?.() ?? null;
      if (!libraryRoot) throw new Error('No active project');
      await this.serial(async () => {
        const library = await this.collectLibraryPackages(libraryRoot);
        const activeIds = library.ordered.map(item => item.id);
        if (ids.length !== activeIds.length || new Set(ids).size !== ids.length || ids.some(id => !activeIds.includes(id))) {
          throw new Error('Package order must contain each active package exactly once');
        }
        await this.writeLibraryOrder(libraryRoot, [...ids]);
      });
      await this.changed();
      return structuredClone(EMPTY);
    }
    return this.mutate(async state => {
      const adoptedIds = state.packages.map(item => item.id);
      const isAdoptedPermutation = ids.length === adoptedIds.length
        && new Set(ids).size === ids.length
        && ids.every(id => adoptedIds.includes(id));
      if (isAdoptedPermutation) {
        const { packageOrder: _order, ...restState } = state;
        return { ...restState, packages: ids.map(id => state.packages.find(item => item.id === id)!) };
      }
      const libraryRoot = await this.options.getLibraryRoot?.() ?? null;
      const library = await this.collectLibraryPackages(libraryRoot);
      const disabled = new Set(state.disabledPackageIds ?? []);
      const activeIds = [
        ...adoptedIds,
        ...library.ordered.map(item => item.id).filter(id => !adoptedIds.includes(id) && !disabled.has(id)),
      ];
      if (ids.length !== activeIds.length || new Set(ids).size !== ids.length || ids.some(id => !activeIds.includes(id))) {
        throw new Error('Package order must contain each adopted package exactly once');
      }
      const orderedAdopted = ids
        .map(id => state.packages.find(item => item.id === id))
        .filter((item): item is AdoptedPerformancePackage => Boolean(item));
      const { packageOrder: _existingOrder, ...restState } = state;
      return {
        ...restState,
        packages: orderedAdopted,
        ...(orderedAdopted.length !== ids.length ? { packageOrder: [...ids] } : {}),
      };
    });
  }

  /** Update explanations without changing file identities or adding aliases. */
  async writeDescriptions(id: string, descriptions: Readonly<Record<string, string>>): Promise<void> {
    const root = this.requireProjectRoot();
    await this.serial(async () => {
      const state = await this.readState(root);
      const adopted = state.packages.find(item => item.id === id);
      if (!adopted) throw new Error(`Package is not adopted: ${id}`);
      const path = await this.projectPath(adopted.manifest, root);
      const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(path)).data));
      const resource = manifest.performanceResources!;
      for (const [key, value] of Object.entries(descriptions)) {
        if (typeof value !== 'string' || !resource.entries.some(entry => entry.id === key)) throw new Error(`Unknown description entry: ${key}`);
      }
      manifest.performanceResources = { ...resource, entries: resource.entries.map(entry => descriptions[entry.id] === undefined ? entry : { ...entry, description: descriptions[entry.id] }) };
      await this.atomicJson(await this.projectPath(STATE, root), { ...state, packages: state.packages.map(item => item.id === id ? { ...item, edited: true } : item) });
      await this.atomicJson(path, manifest);
    });
    if (root === this.options.getProjectRoot()) await this.changed();
  }

  /** Reassign logical entries atomically; source keys, files and explanations stay intact. */
  async writeOwners(id: string, owners: Readonly<Record<string, string | null>>): Promise<void> {
    const root = this.requireProjectRoot();
    await this.serial(async () => {
      const state = await this.readState(root);
      const adopted = state.packages.find(item => item.id === id);
      if (!adopted) throw new Error('动作包已不可用，请刷新后重新选择。');
      const path = await this.projectPath(adopted.manifest, root);
      const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(path)).data));
      const resource = manifest.performanceResources!;
      const changes = new Map(Object.entries(owners));
      for (const [entryId, owner] of changes) {
        if (!resource.entries.some(entry => entry.id === entryId)) throw new Error('待分配的动作已变更，请刷新后重新选择。');
        if (owner !== null) {
          try { packagePath(owner); } catch { throw new Error('角色名格式有误，请使用完整的角色名称。'); }
          if (/[@:]/.test(owner)) throw new Error('角色名不能包含 @ 或 :。');
        }
      }
      const entries = resource.entries.map<PerformancePackageEntry>(entry => {
        if (!changes.has(entry.id)) return entry;
        const { owner: previousOwner, ...rest } = entry;
        const owner = changes.get(entry.id);
        return owner === null ? rest : { ...entry, owner: owner ?? previousOwner };
      });
      const groups = new Map<string, PerformancePackageEntry[]>();
      for (const entry of entries) {
        const key = JSON.stringify([entry.kind, entry.owner, entry.name]);
        const group = groups.get(key) ?? [];
        group.push(entry); groups.set(key, group);
      }
      if ([...groups.values()].some(group => group.length > 1 && group.some(entry => changes.has(entry.id)))) {
        throw new Error('该角色已有同名动作，请分配给其他角色或调整所选动作。');
      }
      manifest.performanceResources = { ...resource, entries };
      await this.atomicJson(await this.projectPath(STATE, root), { ...state, packages: state.packages.map(item => item.id === id ? { ...item, edited: true } : item) });
      await this.atomicJson(path, manifest);
    });
    if (root === this.options.getProjectRoot()) await this.changed();
  }

  async readState(root: string | null = this.options.getProjectRoot()): Promise<ProjectPerformancePackages> {
    if (!root) return structuredClone(EMPTY);
    const path = await this.projectPath(STATE, root);
    if (!await this.files.exists(path)) return structuredClone(EMPTY);
    const raw = packageRecord(JSON.parse((await this.files.readFile(path)).data));
    if (raw.schemaVersion !== 1 || !Array.isArray(raw.packages)) throw new Error('Unsupported project performance configuration');
    const packages = raw.packages.map(value => {
      const item = packageRecord(value);
      const id = packageId(item.id), version = packageString(item.version), manifest = packagePath(item.manifest);
      if (!valid(version) || !manifest.startsWith(`template/performance-packages/${id}/`)) throw new Error('Invalid adopted package');
      if (item.edited !== undefined && typeof item.edited !== 'boolean') throw new Error('Invalid package edit state');
      if (item.previous !== undefined) {
        const previous = packageRecord(item.previous);
        if (!valid(packageString(previous.version)) || !packagePath(previous.manifest).startsWith(`template/performance-packages/${id}/`)) throw new Error('Invalid previous package generation');
      }
      return { ...item, id, version, manifest };
    });
    if (new Set(packages.map(item => item.id)).size !== packages.length) throw new Error('Duplicate adopted package');
    let packageOrder: readonly string[] | undefined;
    if (raw.packageOrder !== undefined) {
      if (!Array.isArray(raw.packageOrder)) throw new Error('Invalid package order');
      packageOrder = raw.packageOrder.map(item => packageId(item));
      if (new Set(packageOrder).size !== packageOrder.length) throw new Error('Duplicate package order entry');
    }
    let disabledPackageIds: readonly string[] | undefined;
    if (raw.disabledPackageIds !== undefined) {
      if (!Array.isArray(raw.disabledPackageIds)) throw new Error('Invalid disabled packages');
      disabledPackageIds = [...new Set(raw.disabledPackageIds.map(item => packageId(item)))];
    }
    const owners = packageRecord(raw.modelOwners);
    for (const owner of Object.values(owners)) packagePath(owner);
    return {
      ...raw,
      schemaVersion: 1,
      packages,
      ...(packageOrder !== undefined ? { packageOrder } : {}),
      ...(disabledPackageIds !== undefined ? { disabledPackageIds } : {}),
      modelOwners: owners as Record<string, string>,
      ...(raw.rolePerformances !== undefined ? { rolePerformances: parseRolePerformances(raw.rolePerformances) } : {}),
    };
  }

  async createReadSession(): Promise<PerformancePackageReadSession> {
    const diagnostics: PerformancePackageDiagnostic[] = [];
    const root = this.options.getProjectRoot();
    const libraryRoot = await this.options.getLibraryRoot?.() ?? null;
    await this.serial(async () => {
      const state = await this.readState(root);
      if (!root || !state.packages.length) return;
      const library = await this.collectLibraryPackages(libraryRoot);
      let changed = false;
      const packages = [...state.packages];
      for (const [index, adopted] of packages.entries()) {
        const latest = library.byId.get(adopted.id);
        if (!latest || !gt(latest.version, adopted.version)) continue;
        if (adopted.edited) { diagnostics.push({ code: 'update-failed', key: adopted.id, message: `已保留项目修改（${adopted.version}）；可用版本 ${latest.version}。导出备份后可从动作包管理重新采用。` }); continue; }
        try { packages[index] = { ...adopted, ...await this.copyPackage(latest.root, root), previous: { version: adopted.version, manifest: adopted.manifest } }; changed = true; }
        catch (error) { diagnostics.push({ code: 'update-failed', key: adopted.id, message: String(error) }); }
      }
      if (changed) await this.atomicJson(await this.projectPath(STATE, root), { ...state, packages });
    });
    const state = await this.readState(root);
    const adoptedEntries: ActivePerformancePackage[] = await Promise.all(state.packages.map(async adopted => {
      const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.projectPath(adopted.manifest, root))).data));
      if (manifest.template.id !== adopted.id || manifest.template.version !== adopted.version || !manifest.performanceResources) throw new Error('Adopted package identity changed');
      return {
        id: adopted.id,
        version: adopted.version,
        scope: 'project',
        root: adopted.manifest.slice(0, adopted.manifest.lastIndexOf('/')),
        manifestPath: adopted.manifest,
        revision: adopted.manifest,
        manifest,
        adopted,
      };
    }));
    const library = await this.collectLibraryPackages(libraryRoot);
    const adoptedIds = new Set(adoptedEntries.map(item => item.id));
    const disabledIds = new Set(state.disabledPackageIds ?? []);
    const libraryEntries: ActivePerformancePackage[] = [];
    const disabledLibraryPackages: DisabledLibraryPerformancePackage[] = [];
    for (const candidate of library.ordered) {
      if (adoptedIds.has(candidate.id)) continue;
      if (disabledIds.has(candidate.id)) {
        disabledLibraryPackages.push({
          id: candidate.id,
          name: candidate.manifest.template.name,
          version: candidate.version,
          root: candidate.root,
          entryCount: candidate.manifest.performanceResources?.entries.length ?? 0,
        });
        continue;
      }
      libraryEntries.push({
        id: candidate.id,
        version: candidate.version,
        scope: 'library',
        root: candidate.root,
        manifestPath: candidate.manifestPath,
        revision: candidate.revision,
        manifest: candidate.manifest,
      });
    }
    const packages = this.orderActivePackages([...adoptedEntries, ...libraryEntries], state.packageOrder);
    const manifests = packages.map(item => item.manifest);
    if (root !== this.options.getProjectRoot()) throw new Error('Active project changed during package preparation');
    if (JSON.stringify(this.updateDiagnostics) !== JSON.stringify(diagnostics)) {
      this.updateDiagnostics = diagnostics; this.publish();
    }
    return {
      state,
      packages,
      manifests,
      ...(disabledLibraryPackages.length ? { disabledLibraryPackages } : {}),
      diagnostics,
      models: new Map(),
      projectRoot: root,
    };
  }

  async resolve(model: string, kind: PerformanceKind, key: string, session?: PerformancePackageReadSession): Promise<PerformancePackageSelection> {
    const read = session ?? await this.createReadSession();
    if (read.projectRoot !== this.options.getProjectRoot()) throw new PerformancePackageResolutionError('stale-session', 'Active project changed during package resolution');
    let pending = read.models.get(model);
    if (!pending) { pending = new Live2DPerformanceSourceReader(this.files, this.options.resolveForRead).read(model); read.models.set(model, pending); }
    const source = await pending;
    if (source.status !== 'ready') throw new PerformancePackageResolutionError('model-unavailable', source.diagnostics.map(item => item.message).join('; '));
    const primary = source.entries.filter(entry => entry.identity.kind === kind && entry.modelSource.composition.every(member => member.slot === 'modelRelativePath'));
    const exact = primary.find(entry => entry.identity.key === key);
    const owner = read.state.modelOwners[model];
    // Opaque original SDK keys remain exact, including keys containing '/'.
    if (exact) return this.modelSelection(model, kind, key, exact);
    const input = parsePerformanceShortName(key);
    const eligible = (entryOwner: string | undefined) => input.owner
      ? entryOwner === input.owner || entryOwner?.split('/').at(-1) === input.owner
      : entryOwner === owner || entryOwner === undefined;
    const rank = (entryOwner: string | undefined) => entryOwner === (input.owner ?? owner) ? 0 : 1;
    if (!input.namespace) {
      const matches = primary.filter(entry => entry.identity.key.split('/').at(-1) === input.name && eligible(entry.identity.key.includes('/') ? entry.identity.key.slice(0, entry.identity.key.lastIndexOf('/')) : undefined));
      if (matches.length) {
        const preferred = matches.filter(entry => rank(entry.identity.key.includes('/') ? entry.identity.key.slice(0, entry.identity.key.lastIndexOf('/')) : undefined) === Math.min(...matches.map(item => rank(item.identity.key.includes('/') ? item.identity.key.slice(0, item.identity.key.lastIndexOf('/')) : undefined))));
        if (preferred.length > 1) throw new PerformancePackageResolutionError('ambiguous', `Ambiguous model performance: ${key}`, preferred.map(entry => entry.identity.key));
        return this.modelSelection(model, kind, key, preferred[0]);
      }
    }
    const activePackages = this.activePackagesOf(read);
    for (const pkg of activePackages) {
      const { manifest } = pkg;
      if (input.namespace && manifest.template.id !== input.namespace) continue;
      const matches = manifest.performanceResources!.entries.filter(entry => entry.kind === kind && entry.name === input.name && eligible(entry.owner));
      if (!matches.length) continue;
      const priority = Math.min(...matches.map(entry => rank(entry.owner)));
      const preferred = matches.filter(entry => rank(entry.owner) === priority);
      if (preferred.length !== 1) throw new PerformancePackageResolutionError('ambiguous', `Ambiguous package performance: ${key}`, preferred.map(entry => `${manifest.template.id}@${entry.owner ? `${entry.owner}:` : ''}${entry.name}`));
      const entry = preferred[0], file = entry.files[0];
      const reference = pkg.scope === 'library'
        ? await this.contained(pkg.root, file.file)
        : `${pkg.root}/${file.file}`;
      const targetFamily = source.models.find(item => item.runtimeFamily !== 'wmdl' && item.composition.every(member => member.slot === 'modelRelativePath'))?.runtimeFamily;
      const runtimeFamily = file.format.startsWith('cubism2') ? 'cubism2' : 'cubism3-plus';
      if (targetFamily !== runtimeFamily) throw new PerformancePackageResolutionError('incompatible', `Performance format ${runtimeFamily} is incompatible with ${targetFamily}`);
      return {
        kind, model, key, sourceKey: entry.sourceKey, namespace: manifest.template.id, packageName: manifest.template.name, entryId: entry.id,
        description: entry.description, file, reference, runtimeFamily, external: true,
        packageScope: pkg.scope,
        packageVersion: pkg.version,
        ...(pkg.scope === 'library' ? { packageRoot: pkg.root } : {}),
      };
    }
    throw new PerformancePackageResolutionError('not-found', `Performance is unavailable: ${model} · ${kind} · ${key}`);
  }

  /** Bounded consumers paginate this read model; no curve files are loaded. */
  async listForModel(model: string, session?: PerformancePackageReadSession): Promise<readonly PerformancePackageCapability[]> {
    const read = session ?? await this.createReadSession();
    const owner = read.state.modelOwners[model];
    const output = new Map<string, PerformancePackageCapability>();
    const implicitNames = new Set<string>();
    for (const manifest of read.manifests) {
      const groups = new Map<string, PerformancePackageEntry[]>();
      const implicit = new Map<string, PerformancePackageEntry[]>();
      for (const entry of manifest.performanceResources!.entries) {
        const group = JSON.stringify([entry.kind, entry.owner, entry.name]);
        const grouped = groups.get(group) ?? [];
        grouped.push(entry);
        groups.set(group, grouped);
        if (entry.owner === owner || entry.owner === undefined) {
          const id = `${entry.kind}:${entry.name}`;
          const items = implicit.get(id) ?? [];
          items.push(entry);
          implicit.set(id, items);
        }
      }
      const capability = (entry: PerformancePackageEntry, key: string): PerformancePackageCapability => ({
        kind: entry.kind, key, sourceKey: entry.sourceKey, model, namespace: manifest.template.id,
        packageName: manifest.template.name,
        owner: entry.owner,
        description: entry.description, parameterIds: entry.files[0].parameterIds,
        runtimeFamily: entry.files[0].format.startsWith('cubism2') ? 'cubism2' : 'cubism3-plus',
      });
      for (const entries of groups.values()) {
        if (entries.length !== 1) continue;
        const entry = entries[0];
        const qualified = `${manifest.template.id}@${entry.owner ? `${entry.owner}:` : ''}${entry.name}`;
        output.set(`${entry.kind}:${qualified}`, capability(entry, qualified));
      }
      for (const [id, entries] of implicit) {
        if (implicitNames.has(id)) continue;
        // A collision in the winning package blocks fallback to later packages.
        implicitNames.add(id);
        const owned = entries.filter(entry => entry.owner === owner);
        const preferred = owned.length ? owned : entries;
        if (preferred.length === 1) output.set(id, capability(preferred[0], preferred[0].name));
      }
    }
    return [...output.values()];
  }

  private async modelSelection(model: string, kind: PerformanceKind, key: string, source: Live2DPerformanceReadResult['entries'][number]): Promise<PerformancePackageSelection> {
    const declared = source.declarations[0];
    if (!declared?.file) throw new PerformancePackageResolutionError('not-found', `Model performance has no file: ${key}`);
    const path = await this.options.resolveForRead(declared.file.reference);
    const metadata = readLive2DPerformanceFileMetadata((await this.files.readFile(path)).data, kind, { kind: 'file', reference: declared.file.reference, resolvedPath: path });
    return { model, kind, key, sourceKey: source.identity.key, external: false, reference: declared.file.reference,
      runtimeFamily: source.modelSource.runtimeFamily === 'cubism2' ? 'cubism2' : 'cubism3-plus',
      file: { file: declared.file.reference, format: metadata.format, parameterIds: metadata.parameterIds,
        durationSeconds: metadata.durationSeconds, fadeInSeconds: declared.fadeInSeconds ?? metadata.fadeInSeconds, fadeOutSeconds: declared.fadeOutSeconds ?? metadata.fadeOutSeconds } };
  }

  private activePackagesOf(session: PerformancePackageReadSession): readonly ActivePerformancePackage[] {
    if (session.packages) return session.packages;
    return session.manifests.map((manifest, index) => {
      const adopted = session.state.packages[index];
      const manifestPath = adopted?.manifest ?? '';
      return {
        id: manifest.template.id,
        version: adopted?.version ?? manifest.template.version,
        scope: 'project' as const,
        root: manifestPath.slice(0, manifestPath.lastIndexOf('/')),
        manifestPath,
        revision: manifestPath,
        manifest,
        adopted,
      };
    });
  }

  private sortAdoptedByOrder(
    packages: readonly AdoptedPerformancePackage[],
    order?: readonly string[],
  ): readonly AdoptedPerformancePackage[] {
    if (!order?.length) return packages;
    const rank = new Map(order.map((id, index) => [id, index]));
    return [...packages].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }

  private orderActivePackages(
    packages: readonly ActivePerformancePackage[],
    order?: readonly string[],
  ): readonly ActivePerformancePackage[] {
    if (!order?.length) return packages;
    const rank = new Map(order.map((id, index) => [id, index]));
    return [...packages].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }

  private sessionLibrarySignature(session: PerformancePackageReadSession): string {
    return JSON.stringify((session.packages ?? [])
      .filter(item => item.scope === 'library')
      .map(item => [item.id, item.version, item.revision]));
  }

  private computeLibrarySignature(
    ordered: readonly LibraryPackageCandidate[],
    state: ProjectPerformancePackages,
  ): string {
    const adoptedIds = new Set(state.packages.map(item => item.id));
    const disabledIds = new Set(state.disabledPackageIds ?? []);
    return JSON.stringify(ordered
      .filter(item => !adoptedIds.has(item.id) && !disabledIds.has(item.id))
      .map(item => [item.id, item.version, item.revision]));
  }

  private nextLibraryVersion(versions: readonly (string | undefined)[]): string {
    const validVersions = versions.filter((value): value is string => Boolean(value && valid(value)));
    if (!validVersions.length) return '1.0.0';
    let highest = validVersions[0];
    for (const candidate of validVersions.slice(1)) {
      if (gt(candidate, highest)) highest = candidate;
    }
    const bumped = inc(highest, 'patch');
    if (!bumped || !valid(bumped) || !gt(bumped, highest)) return `${highest}.1`;
    return bumped;
  }

  private async libraryRevision(manifestPath: string, raw: string): Promise<string> {
    const canonical = this.files.realpath ? await this.files.realpath(manifestPath).catch(() => manifestPath) : manifestPath;
    const hash = await digest(new TextEncoder().encode(raw));
    return `library:${canonical.replace(/\\/g, '/')}#${hash}`;
  }

  private async canonicalKey(filePath: string): Promise<string> {
    const resolved = this.files.realpath ? await this.files.realpath(filePath).catch(() => filePath) : filePath;
    return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  private async readLibraryOrder(libraryRoot: string | null): Promise<readonly string[]> {
    if (!libraryRoot) return this.libraryOrderCache;
    try {
      const path = await this.files.join(libraryRoot, LIBRARY_ORDER_FILE);
      if (await this.files.exists(path)) {
        const parsed = JSON.parse((await this.files.readFile(path)).data) as unknown;
        if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
          this.libraryOrderCache = parsed;
          return parsed;
        }
      }
    } catch {
      // Ignore unreadable order metadata; fallback to discovery order.
    }
    return this.libraryOrderCache;
  }

  private async writeLibraryOrder(libraryRoot: string, ids: readonly string[]): Promise<void> {
    this.libraryOrderCache = [...ids];
    try {
      const path = await this.files.join(libraryRoot, LIBRARY_ORDER_FILE);
      await this.files.ensureDir(libraryRoot);
      await this.files.writeFile(path, `${JSON.stringify(ids, null, 2)}\n`);
    } catch {
      // Best-effort ordering persistence must never fail package publication.
    }
  }

  private async recordLibraryOrder(libraryRoot: string, id: string): Promise<void> {
    const existing = [...await this.readLibraryOrder(libraryRoot)];
    if (!existing.includes(id)) {
      existing.push(id);
      await this.writeLibraryOrder(libraryRoot, existing);
    }
  }

  private async collectLibraryPackages(libraryRoot: string | null): Promise<{
    readonly byId: ReadonlyMap<string, LibraryPackageCandidate>;
    readonly ordered: readonly LibraryPackageCandidate[];
  }> {
    const rootQueue: { readonly root: string; readonly inUserLibrary: boolean; readonly discoveryIndex: number }[] = [];
    const seenRoots = new Map<string, number>();
    let discoveryIndex = 0;

    const enqueue = async (packageRoot: string, inUserLibrary: boolean) => {
      const key = await this.canonicalKey(packageRoot);
      const existingIndex = seenRoots.get(key);
      if (existingIndex !== undefined) {
        if (inUserLibrary && !rootQueue[existingIndex].inUserLibrary) {
          rootQueue[existingIndex] = { ...rootQueue[existingIndex], inUserLibrary: true };
        }
        return;
      }
      seenRoots.set(key, rootQueue.length);
      rootQueue.push({ root: packageRoot, inUserLibrary, discoveryIndex: discoveryIndex++ });
    };

    for (const pkg of this.options.catalog?.getPackages() ?? []) {
      if (pkg.source.scope === 'project' || !pkg.manifest.performanceResources || !pkg.source.packageRoot) continue;
      await enqueue(pkg.source.packageRoot, false);
    }

    if (libraryRoot) {
      const templatesDir = await this.files.join(libraryRoot, 'templates');
      if (await this.files.exists(templatesDir)) {
        const entries = await this.files.readDir(templatesDir).catch(() => []);
        const sortedEntries = [...entries].sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of sortedEntries) {
          if (!entry.isDirectory || entry.name.startsWith('.')) continue;
          const manifestPath = await this.files.join(entry.path, 'manifest.v2.json');
          if (await this.files.exists(manifestPath)) await enqueue(entry.path, true);
        }
      }
    }

    const winners = new Map<string, { readonly candidate: LibraryPackageCandidate; readonly discoveryIndex: number }>();
    for (const item of rootQueue) {
      try {
        const manifestPath = await this.files.join(item.root, 'manifest.v2.json');
        const raw = (await this.files.readFile(manifestPath)).data;
        const manifest = parseTemplatePackageManifest(JSON.parse(raw));
        if (!manifest.performanceResources || !valid(manifest.template.version)) continue;
        const id = packageId(manifest.template.id);
        const revision = await this.libraryRevision(manifestPath, raw);
        const candidate: LibraryPackageCandidate = {
          id,
          version: manifest.template.version,
          root: item.root,
          manifestPath,
          revision,
          manifest,
          inUserLibrary: item.inUserLibrary,
        };
        const current = winners.get(id);
        const wins = !current
          || gt(candidate.version, current.candidate.version)
          || (!gt(current.candidate.version, candidate.version) && candidate.inUserLibrary && !current.candidate.inUserLibrary);
        if (wins) winners.set(id, { candidate, discoveryIndex: item.discoveryIndex });
      } catch {
        // Ignore non-performance or unreadable manifests in shared roots.
      }
    }

    const savedOrder = await this.readLibraryOrder(libraryRoot);
    const orderRank = new Map(savedOrder.map((id, index) => [id, index]));
    const ordered = [...winners.values()]
      .sort((a, b) => {
        const ra = orderRank.get(a.candidate.id) ?? Number.MAX_SAFE_INTEGER;
        const rb = orderRank.get(b.candidate.id) ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return a.discoveryIndex - b.discoveryIndex;
      })
      .map(item => item.candidate);
    return { byId: new Map(ordered.map(item => [item.id, item])), ordered };
  }

  private async copyPackage(root: string, projectRoot: string): Promise<AdoptedPerformancePackage> {
    return (await this.copyPackageWithManifest(root, projectRoot)).adopted;
  }

  private async copyPackageWithManifest(
    root: string,
    projectRoot: string,
  ): Promise<{ readonly adopted: AdoptedPerformancePackage; readonly manifest: TemplatePackageManifest }> {
    const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.files.join(root, 'manifest.v2.json'))).data));
    const id = packageId(manifest.template.id), version = manifest.template.version;
    if (!valid(version) || !manifest.performanceResources) throw new Error('Not a supported performance package');
    // Immutable generations keep a failed copy from damaging the adopted version.
    const generation = crypto.randomUUID();
    const destination = `template/performance-packages/${id}/${version}-${generation}`;
    const destinationRoot = await this.projectPath(destination, projectRoot);
    const written = await this.writeValidatedPackageCopy(root, destinationRoot);
    const manifestPath = `${destination}/manifest.v2.json`;
    return { adopted: { id, version, manifest: manifestPath }, manifest: written };
  }

  private async writeValidatedPackageCopy(sourceRoot: string, destinationRoot: string): Promise<TemplatePackageManifest> {
    const manifest = parseTemplatePackageManifest(JSON.parse((await this.files.readFile(await this.files.join(sourceRoot, 'manifest.v2.json'))).data));
    const version = manifest.template.version;
    packageId(manifest.template.id);
    if (!valid(version) || !manifest.performanceResources) throw new Error('Not a supported performance package');
    const copied = new Set<string>();
    const inspected = new Map<string, { readonly prepared: PreparedPackageFile; readonly file: string }>();
    const renamedPaths = new Set<string>();
    const addedPaths = new Set<string>();
    const entries: PerformancePackageEntry[] = [];
    for (const entry of manifest.performanceResources.entries) {
      const files: PerformancePackageFile[] = [];
      for (const file of entry.files) {
        const source = await this.contained(sourceRoot, file.file);
        const metadataKey = JSON.stringify([file.file, entry.kind]);
        let cached = inspected.get(metadataKey);
        if (!cached) {
          const prepared = preparePackageFile((await this.files.readFile(source)).data, entry.kind, file.file);
          const suffix = { 'cubism2-motion': 'mtn', 'cubism3-motion': 'motion3.json', 'cubism2-expression': 'exp.json', 'cubism3-expression': 'exp3.json' }[prepared.metadata.format];
          const nextFile = prepared.normalized ? `resources/${await digest(prepared.bytes)}.${suffix}` : file.file;
          cached = { prepared, file: nextFile };
          inspected.set(metadataKey, cached);
        }
        const { prepared, file: nextFile } = cached;
        const actual = prepared.metadata;
        if (actual.format !== file.format || JSON.stringify(actual.parameterIds) !== JSON.stringify(file.parameterIds) || actual.durationSeconds !== file.durationSeconds) throw new Error(`Performance metadata disagrees with file: ${file.file}`);
        if (nextFile !== file.file) {
          renamedPaths.add(file.file);
          addedPaths.add(nextFile);
        }
        files.push(nextFile === file.file ? file : { ...file, file: nextFile });
        if (copied.has(nextFile)) continue;
        const target = await this.files.join(destinationRoot, packagePath(nextFile));
        if (prepared.normalized || await this.canonicalKey(source) !== await this.canonicalKey(target)) {
          await this.files.ensureDir(await this.files.dirname(target));
          if (prepared.normalized) await this.files.writeFile(target, prepared.text);
          else await this.files.copyFile(source, target);
        }
        copied.add(nextFile);
      }
      entries.push(files.every((file, index) => file === entry.files[index]) ? entry : { ...entry, files });
    }
    if (renamedPaths.size > 0) {
      manifest.performanceResources = { ...manifest.performanceResources, entries };
      const existingPaths = new Set<string>();
      const retainedAssets = (manifest.assets?.index ?? []).filter(asset => {
        if (renamedPaths.has(asset.path)) return false;
        existingPaths.add(asset.path);
        return true;
      });
      const appendedAssets = [...addedPaths]
        .filter(path => !existingPaths.has(path))
        .sort()
        .map(path => ({ id: path, path }));
      manifest.assets = { ...manifest.assets, index: [...retainedAssets, ...appendedAssets] };
    }
    const performancePaths = new Set(entries.flatMap(entry => entry.files.map(file => file.file)));
    for (const asset of manifest.assets?.index ?? []) {
      if (performancePaths.has(asset.path)) continue;
      const source = await this.contained(sourceRoot, asset.path);
      const target = await this.files.join(destinationRoot, packagePath(asset.path));
      if (await this.canonicalKey(source) === await this.canonicalKey(target)) continue;
      await this.files.ensureDir(await this.files.dirname(target));
      await this.files.copyFile(source, target);
    }
    await this.atomicJson(await this.files.join(destinationRoot, 'manifest.v2.json'), manifest);
    return manifest;
  }

  private async contained(root: string, relative: string): Promise<string> {
    packagePath(relative);
    const path = await this.files.join(root, relative);
    if (!this.files.realpath) throw new Error('Package adoption requires canonical path containment');
    {
      const base = (await this.files.realpath(root)).replace(/\\/g, '/').replace(/\/$/, '');
      const resolved = (await this.files.realpath(path)).replace(/\\/g, '/');
      if (!resolved.startsWith(`${base}/`)) throw new Error(`Package file escapes root: ${relative}`);
    }
    return path;
  }
  private requireProjectRoot(): string {
    const root = this.options.getProjectRoot();
    if (!root) throw new Error('No active project');
    return root;
  }
  private async projectPath(relative: string, root: string | null = this.options.getProjectRoot()): Promise<string> {
    if (!root) throw new Error('No active project');
    return this.files.join(root, packagePath(relative));
  }
  private async atomicJson(path: string, value: unknown): Promise<void> {
    if (!this.files.replaceFile) throw new Error('Atomic file replacement is required');
    await this.files.ensureDir(await this.files.dirname(path));
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    await this.files.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await this.files.replaceFile(temporary, path);
  }
  private async mutate(update: (state: ProjectPerformancePackages, root: string) => Promise<ProjectPerformancePackages>): Promise<ProjectPerformancePackages> {
    const root = this.requireProjectRoot();
    const state = await this.serial(async () => {
      const state = await update(await this.readState(root), root);
      await this.atomicJson(await this.projectPath(STATE, root), state);
      return state;
    });
    if (root === this.options.getProjectRoot()) await this.changed();
    return state;
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.catch(() => {});
    return result;
  }
}
