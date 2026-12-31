import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ExternalLibraryMount,
  ProjectMetadata,
  ProjectState,
  ProjectTemplateConfiguration,
} from '../../api/types/project';
import type {
  AgentToolResult,
  AgentValidateSceneDiagnostic,
  ProjectAgentToolName,
} from '../../api/types/project-agent';
import type { CompiledScene, CurrentSceneDocument } from '../../api/types/semantic-scene';
import { DEFAULT_VIDEO_FORMAT, type ProjectVideoFormat } from '../../api/types/video-format';
import { DocumentStore } from '../../ui/store/DocumentStore';
import { createModelCapabilityPort } from '../ai-authoring/ModelCapabilityPort';
import { ProjectPathResolver } from '../io/ProjectPathResolver';
import { ProjectResourceService } from '../io/ProjectResourceService';
import { ProjectSession } from '../io/ProjectSession';
import { ProjectWorkspaceService } from '../io/ProjectWorkspaceService';
import { discoverExternalPerformanceFiles } from '../live2d/ExternalPerformanceFiles';
import { Live2DPerformanceCatalog } from '../live2d/Live2DPerformanceCatalog';
import { PerformancePackageService } from '../live2d/PerformancePackageService';
import { projectMetadataCodec } from '../project/ProjectMetadataCodec';
import { ProjectAgentNodeProjectFs } from '../project-agent/ProjectAgentNodeProjectFs';
import type {
  ProjectAgentReadPorts,
  ProjectAgentSceneSnapshot,
  ProjectAgentWritePorts,
} from '../project-agent/ProjectAgentPorts';
import { createProjectAgentProjectReadPorts } from '../project-agent/ProjectAgentProjectReadPorts';
import { createProjectAgentResourcePorts } from '../project-agent/ProjectAgentResourcePorts';
import { ProjectAgentTaskState } from '../project-agent/ProjectAgentTaskState';
import { ProjectAgentToolRegistry } from '../project-agent/ProjectAgentToolRegistry';
import { createProjectAgentAuthoringGate } from '../project-agent-service/ProjectAgentAuthoringGate';
import { describeProjectAgentDialogueStyles } from '../project-agent-service/ProjectAgentDialogueStyles';
import {
  createProjectAgentOverviewPort,
  type ProjectAgentOverviewSource,
} from '../project-agent-service/ProjectAgentOverviewPort';
import { createProjectAgentPerformanceCatalogResolver } from '../project-agent-service/ProjectAgentPerformanceCatalogResolver';
import { runProjectAgentSceneValidation } from '../project-agent-service/ProjectAgentSceneValidation';
import { performanceFileKind } from '../resource-authoring/PerformanceFileKinds';
import { ResourceAuthoringIndexBuilder } from '../resource-authoring/ResourceAuthoringIndexBuilder';
import { listResourceFiles } from '../resource-authoring/ResourceFileScanner';
import {
  CompatibleSceneSession,
  sceneDocumentCodec,
  sceneStatementCompiler,
  type SceneCompatibilityIssue,
} from '../semantic-scene';
import { createTemplateInitializedScene } from '../template-package';
import { TemplateAssetResolver } from '../template-package/TemplateAssetResolver';
import { TemplatePackageDiscovery } from '../template-package/TemplatePackageDiscovery';
import { templateMetadataMatchesId } from '../template-package/TemplatePackageManifest';
import { createPerformanceProfileProviderFromTemplatePackages } from '../template-package/TemplatePerformanceProfileProvider';
import { NodeFileAccess, writeJsonFileAtomic } from './NodeFileAccess';

export interface HeadlessOpenError {
  readonly ok: false;
  readonly code:
    | 'invalid_project'
    | 'scene_not_found'
    | 'invalid_scene'
    | 'migration_required'
    | 'incompatible_scene'
    | 'invalid_template_packages';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export function isHeadlessOpenError(
  value: HeadlessProjectWorkspace | HeadlessOpenError,
): value is HeadlessOpenError {
  return 'ok' in value && value.ok === false;
}

export interface HeadlessProjectWorkspaceOptions {
  readonly projectDir: string;
  readonly sceneRelPath?: string;
  readonly externalMounts?: readonly ExternalLibraryMount[];
  /** Optional shared user-library root (`<userData>`) for cross-project performance packages. */
  readonly libraryRoot?: string;
  readonly getLibraryRoot?: () => Promise<string | null> | string | null;
}

export interface CreateHeadlessProjectOptions extends Pick<CreateHeadlessSceneOptions, 'title' | 'sceneId' | 'overwrite'> {
  readonly sceneRelPath?: string;
  readonly projectDir: string;
  readonly name?: string;
  readonly videoFormat?: ProjectVideoFormat;
  readonly templates?: ProjectTemplateConfiguration;
  readonly externalMounts?: readonly ExternalLibraryMount[];
  /** Optional shared user-library root (`<userData>`) containing templates/. */
  readonly libraryRoot?: string;
}

export interface CreateHeadlessSceneOptions {
  readonly projectDir: string;
  readonly sceneRelPath: string;
  readonly title?: string;
  readonly sceneId?: string;
  readonly registerInProject?: boolean;
  readonly overwrite?: boolean;
  readonly externalMounts?: readonly ExternalLibraryMount[];
  /** Optional shared user-library root (`<userData>`) containing templates/. */
  readonly libraryRoot?: string;
}

export interface HeadlessCompileSummary {
  readonly sceneId: string;
  readonly title: string;
  readonly durationSeconds: number;
  readonly statementCount: number;
  readonly companionCount: number;
  readonly compiledActionCount: number;
  readonly actionCountsByType: Readonly<Record<string, number>>;
  readonly characterIds: readonly string[];
  readonly actions?: CompiledScene['actions'];
}

export interface HeadlessWriteOptions {
  readonly dryRun?: boolean;
  readonly expectedRevision?: string;
}

function normalizeProjectRelative(pathValue: string): string {
  return pathValue
    .replace(/\\/g, '/')
    .replace(/^(?:\/+|\.\/)+/, '')
    .replace(/\/+$/, '');
}

function isPathWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function ensureContainedScenePath(
  projectDir: string,
  sceneAbsPath: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(path.resolve(projectDir));
  } catch (error) {
    return { ok: false, message: `Unable to resolve project root: ${messageOf(error)}` };
  }

  let targetStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    targetStat = await fs.lstat(sceneAbsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ok: false, message: `Unable to inspect scene path: ${messageOf(error)}` };
    }
  }
  if (targetStat?.isSymbolicLink()) {
    try {
      const realTarget = await fs.realpath(sceneAbsPath);
      if (!isPathWithinRoot(realRoot, realTarget)) {
        return { ok: false, message: `Scene symlink escapes project root: "${sceneAbsPath}"` };
      }
    } catch {
      return { ok: false, message: `Scene path is a dangling symlink: "${sceneAbsPath}"` };
    }
  }

  let probe = path.resolve(sceneAbsPath);
  while (true) {
    try {
      const realProbe = await fs.realpath(probe);
      if (!isPathWithinRoot(realRoot, realProbe)) {
        return { ok: false, message: `Scene path escapes project root via symlink: "${sceneAbsPath}"` };
      }
      return { ok: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { ok: false, message: `Unable to resolve scene path: ${messageOf(error)}` };
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return { ok: false, message: `Unable to locate existing parent for scene path: "${sceneAbsPath}"` };
      }
      probe = parent;
    }
  }
}

async function discoverWorkspacePackages(
  fileAccess: NodeFileAccess,
  projectDir: string,
  externalMounts: readonly ExternalLibraryMount[],
  libraryRoot?: string,
) {
  const trimmedLibraryRoot = libraryRoot?.trim();
  const resolvedLibraryRoot = trimmedLibraryRoot ? path.resolve(trimmedLibraryRoot) : null;
  const discovery = new TemplatePackageDiscovery(fileAccess);
  return discovery.discoverFromLibraryRoots({
    projectRoot: projectDir,
    libraryRoots: [
      projectDir,
      ...(resolvedLibraryRoot ? [resolvedLibraryRoot] : []),
      ...externalMounts.map((mount) => mount.path),
    ],
  });
}

function resolveContainedScenePath(
  projectDir: string,
  rawRelPath: string,
): { ok: true; sceneRelPath: string; sceneAbsPath: string } | { ok: false; message: string } {
  const trimmed = rawRelPath.trim();
  if (!trimmed) {
    return { ok: false, message: 'sceneRelPath must be a non-empty project-relative path' };
  }
  if (
    /^[a-zA-Z]:/.test(trimmed)
    || /^(https?:|asset:|file:)/i.test(trimmed)
    || trimmed.startsWith('/')
    || trimmed.startsWith('\\')
    || path.isAbsolute(trimmed)
  ) {
    return { ok: false, message: `sceneRelPath must be project-relative, got "${rawRelPath}"` };
  }
  const segments = trimmed.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === '..' || segment === '.')) {
    return {
      ok: false,
      message: 'sceneRelPath must not contain "." or ".." path segments',
    };
  }
  const sceneRelPath = segments.join('/');
  const resolvedRoot = path.resolve(projectDir);
  const sceneAbsPath = path.resolve(resolvedRoot, sceneRelPath);
  const relative = path.relative(resolvedRoot, sceneAbsPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return { ok: false, message: `sceneRelPath escapes project root: "${rawRelPath}"` };
  }
  return { ok: true, sceneRelPath, sceneAbsPath };
}

function computeRevisionHash(serialized: string): string {
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deriveSceneEntryId(sceneRelPath: string, existingIds: ReadonlySet<string>): string {
  const base = path.basename(sceneRelPath, path.extname(sceneRelPath))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'scene';
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/**
 * Pure Node.js headless workspace runtime for AeonStagery domain operations:
 * validation, compilation, Live2D/mount catalog resolution, atomic semantic
 * authoring with ADR-0031 unknown-field preservation, and project/scene init.
 */
export class HeadlessProjectWorkspace {
  readonly projectDir: string;
  readonly projectFilePath: string;
  readonly metadata: ProjectMetadata;
  readonly sceneRelPath: string;
  readonly sceneAbsPath: string;
  readonly toolRegistry: ProjectAgentToolRegistry;

  private readonly documentStore: DocumentStore;
  private readonly validateAuthoringGate: (
    document: CurrentSceneDocument,
  ) => Promise<readonly AgentValidateSceneDiagnostic[]>;
  private currentRevision: string;
  private activeDryRun = false;
  private dispatchQueue: Promise<void> = Promise.resolve();

  private constructor(options: {
    projectDir: string;
    projectFilePath: string;
    metadata: ProjectMetadata;
    sceneRelPath: string;
    sceneAbsPath: string;
    documentStore: DocumentStore;
    toolRegistry: ProjectAgentToolRegistry;
    validateAuthoringGate: (document: CurrentSceneDocument) => Promise<readonly AgentValidateSceneDiagnostic[]>;
    initialRevision: string;
  }) {
    this.projectDir = options.projectDir;
    this.projectFilePath = options.projectFilePath;
    this.metadata = options.metadata;
    this.sceneRelPath = options.sceneRelPath;
    this.sceneAbsPath = options.sceneAbsPath;
    this.documentStore = options.documentStore;
    this.toolRegistry = options.toolRegistry;
    this.validateAuthoringGate = options.validateAuthoringGate;
    this.currentRevision = options.initialRevision;
  }

  get sceneRevision(): string {
    return this.currentRevision;
  }

  getDocument(): CurrentSceneDocument {
    const doc = this.documentStore.getCurrentSceneDocumentSnapshot();
    if (!doc) {
      throw new Error('HeadlessProjectWorkspace has no loaded scene document');
    }
    return doc;
  }

  static async open(
    options: HeadlessProjectWorkspaceOptions,
  ): Promise<HeadlessProjectWorkspace | HeadlessOpenError> {
    const fail = (
      code: HeadlessOpenError['code'],
      message: string,
      details?: Readonly<Record<string, unknown>>,
    ): HeadlessOpenError => ({ ok: false, code, message, ...(details ? { details } : {}) });

    const projectDir = path.resolve(options.projectDir);
    const projectFilePath = path.join(projectDir, 'project.json');
    let rawProjectText: string;
    try {
      rawProjectText = await fs.readFile(projectFilePath, 'utf8');
    } catch {
      return fail('invalid_project', `project.json does not exist at ${projectFilePath}`);
    }

    let rawProject: unknown;
    try {
      rawProject = JSON.parse(rawProjectText);
    } catch (error) {
      return fail('invalid_project', `project.json is not valid JSON: ${messageOf(error)}`);
    }

    let metadata: ProjectMetadata;
    try {
      metadata = projectMetadataCodec.parseKnownProjection(rawProject);
    } catch (error) {
      return fail('invalid_project', `project.json is not valid: ${messageOf(error)}`);
    }

    const defaultScene = metadata.scenes.find((scene) => scene.id === metadata.defaultSceneId)
      ?? metadata.scenes[0];
    const requestedRel = options.sceneRelPath
      ? normalizeProjectRelative(options.sceneRelPath)
      : defaultScene
        ? normalizeProjectRelative(defaultScene.path)
        : '';
    if (!requestedRel) {
      return fail('scene_not_found', 'Project has no registered scenes and no --scene path was provided');
    }

    const entry = metadata.scenes.find(
      (candidate) => normalizeProjectRelative(candidate.path) === requestedRel,
    );
    if (!entry) {
      return fail(
        'scene_not_found',
        `No scene entry registered for path "${requestedRel}"`,
        { availableScenes: metadata.scenes.map((scene) => scene.path) },
      );
    }

    const contained = resolveContainedScenePath(projectDir, entry.path);
    if (!contained.ok) {
      return fail('invalid_scene', contained.message);
    }
    const sceneAbsPath = contained.sceneAbsPath;
    const realContained = await ensureContainedScenePath(projectDir, sceneAbsPath);
    if (!realContained.ok) {
      return fail('invalid_scene', realContained.message);
    }
    let rawSceneText: string;
    try {
      rawSceneText = await fs.readFile(sceneAbsPath, 'utf8');
    } catch (error) {
      return fail('invalid_scene', `Scene file is unreadable: ${messageOf(error)}`);
    }

    let parsedScene: unknown;
    try {
      parsedScene = JSON.parse(rawSceneText);
    } catch (error) {
      return fail('invalid_scene', `Scene file is not valid JSON: ${messageOf(error)}`);
    }

    const opened = CompatibleSceneSession.open(parsedScene);
    if (opened.status === 'migration_required') {
      return fail(
        'migration_required',
        `Scene requires schema migration from v${opened.plan.sourceEpoch} to v${opened.plan.targetEpoch} before headless editing`,
        {
          sourceEpoch: opened.plan.sourceEpoch,
          targetEpoch: opened.plan.targetEpoch,
          warnings: opened.plan.warnings,
        },
      );
    }
    if (opened.status === 'incompatible' || opened.status === 'invalid') {
      const issue = opened.issue as SceneCompatibilityIssue;
      return fail(
        opened.status === 'incompatible' ? 'incompatible_scene' : 'invalid_scene',
        issue.message,
        { issueCode: issue.code, ...(issue.path ? { path: issue.path } : {}) },
      );
    }

    const compatibleSession = opened.session;
    const document = compatibleSession.projection;
    const initialRevision = computeRevisionHash(rawSceneText);

    const projectState: ProjectState = {
      rootPath: projectDir,
      projectFilePath,
      metadata,
    };

    const assetRoots = Object.fromEntries(Object.entries(metadata.assetRoots));
    const documentStore = new DocumentStore();
    documentStore._replaceCurrentSceneDocumentSnapshot(document);
    documentStore._setFilePath(sceneAbsPath);

    const fsAdapter = new ProjectAgentNodeProjectFs();
    const fileAccess = new NodeFileAccess();
    const getExternalMounts = (): readonly ExternalLibraryMount[] => options.externalMounts ?? [];

    const readPorts = createProjectAgentProjectReadPorts({
      fs: fsAdapter,
      getProjectRoot: () => projectDir,
      getExternalMounts,
    });

    let lastResolvedLibraryRoot: string | null = null;
    const resolveLibraryRoot = async (): Promise<string | null> => {
      const configured = await options.getLibraryRoot?.();
      const raw = configured ?? options.libraryRoot ?? null;
      const trimmed = raw?.trim();
      const resolved = trimmed ? path.resolve(trimmed) : null;
      lastResolvedLibraryRoot = resolved;
      return resolved;
    };

    const templateDiscovery = new TemplatePackageDiscovery(fileAccess);
    const discoverPackages = async () => {
      const libraryRoot = await resolveLibraryRoot();
      return templateDiscovery.discoverFromLibraryRoots({
        projectRoot: projectDir,
        libraryRoots: [
          projectDir,
          ...(libraryRoot ? [libraryRoot] : []),
          ...getExternalMounts().map((mount) => mount.path),
        ],
      });
    };
    let discovered = await discoverPackages();
    if (discovered.issues.length > 0) {
      return fail(
        'invalid_template_packages',
        discovered.issues.map((issue) => issue.message).join('; '),
      );
    }
    let performanceProfiles = createPerformanceProfileProviderFromTemplatePackages(
      discovered.packages,
      metadata.templates?.enabledTemplateIds,
    );

    const resourcePorts = createProjectAgentResourcePorts({
      fs: fsAdapter,
      getProject: () => projectState,
      getExternalMounts,
      getTemplatePackages: () => discovered.packages,
    });

    const performancePackages = new PerformancePackageService(fileAccess, {
      getProjectRoot: () => projectState.rootPath,
      getLibraryRoot: resolveLibraryRoot,
      resolveForRead: resourcePorts.resolveForRead,
      catalog: {
        getPackages: () => discovered.packages,
        refresh: async () => {
          discovered = await discoverPackages();
        },
      },
    });

    const rawPerformanceCatalog = new Live2DPerformanceCatalog(
      fileAccess,
      resourcePorts.resolveForRead,
      async (include) => {
        const index = await new ResourceAuthoringIndexBuilder(fileAccess).build(
          projectState,
          discovered.packages,
        );
        for (const mount of getExternalMounts()) {
          for (const file of await listResourceFiles(fileAccess, mount.path)) {
            const key = performanceFileKind(file);
            if (key) {
              index.add({
                key,
                namespace: 'project',
                portablePath: `@mount/${mount.id}/${file}`,
                source: 'convention',
              });
            }
          }
        }
        return discoverExternalPerformanceFiles(
          index.entries(),
          fileAccess,
          async (candidate) => {
            if (candidate.namespace === 'project') {
              return resourcePorts.resolveForRead(candidate.portablePath);
            }
            const template = discovered.packages.find((pkg) =>
              templateMetadataMatchesId(pkg.manifest.template, candidate.namespace),
            );
            if (!template) throw new Error(`Template is unavailable: ${candidate.namespace}`);
            return new TemplateAssetResolver(fileAccess).resolveAsset(template, candidate.portablePath);
          },
          include,
        );
      },
      performancePackages,
    );

    const performanceRevision = () => JSON.stringify([
      projectState.rootPath,
      metadata.projectId,
      metadata.assetRoots,
      metadata.embeddedLibraryMounts,
      getExternalMounts(),
      lastResolvedLibraryRoot,
      metadata.templates?.enabledTemplateIds,
    ]);

    const refreshPackages = async (): Promise<void> => {
      const fresh = await discoverPackages();
      if (fresh.issues.length > 0) {
        throw new Error(fresh.issues.map((issue) => issue.message).join('; '));
      }
      discovered = fresh;
      performanceProfiles = createPerformanceProfileProviderFromTemplatePackages(
        fresh.packages,
        metadata.templates?.enabledTemplateIds,
      );
    };

    type WrappedPerformanceCatalog = Pick<
      Live2DPerformanceCatalog,
      'query' | 'resolveSelection' | 'resolveAuthoredSelection'
    > & { readonly createReadSession: () => WrappedPerformanceCatalog };

    const wrapPerformanceCatalog = (
      target: Live2DPerformanceCatalog,
      refreshOnce: boolean,
    ): WrappedPerformanceCatalog => {
      let refreshed: Promise<void> | undefined;
      const ensureFresh = (): Promise<void> => {
        if (!refreshOnce) return refreshPackages();
        refreshed ??= refreshPackages().catch((error) => {
          refreshed = undefined;
          throw error;
        });
        return refreshed;
      };
      return {
        async query(input) {
          await ensureFresh();
          return target.query({
            ...input,
            profileProvider: performanceProfiles,
            sourceRevision: performanceRevision(),
          });
        },
        resolveAuthoredSelection: (snapshot, selection) =>
          target.resolveAuthoredSelection(snapshot, selection),
        resolveSelection: (snapshot, selection) =>
          target.resolveSelection(snapshot, selection),
        createReadSession: () =>
          wrapPerformanceCatalog(rawPerformanceCatalog.createReadSession(), true),
      };
    };

    const performanceCatalog = wrapPerformanceCatalog(rawPerformanceCatalog, false);

    const performanceCapabilities = createModelCapabilityPort(performanceCatalog, () => ({
      profileProvider: performanceProfiles,
      sourceRevision: performanceRevision(),
    }));

    const validateAuthoringGate = createProjectAgentAuthoringGate({
      validateStructure: runProjectAgentSceneValidation,
      inspectResource: resourcePorts.resourceInspect.inspectResource,
      performanceCapabilities,
    });

    const projectAgentReadPorts: ProjectAgentReadPorts = {
      overview: createProjectAgentOverviewPort({
        getSource: (): ProjectAgentOverviewSource => ({
          name: metadata.name,
          projectVersion: metadata.projectVersion,
          activeScene: { name: entry.name, path: entry.path },
          scenes: metadata.scenes,
          assetRoots,
          ...(metadata.templates ? {
            templates: {
              enabledTemplateIds: metadata.templates.enabledTemplateIds,
              defaults: { ...metadata.templates.defaults },
            },
          } : {}),
          dialogueStyles: describeProjectAgentDialogueStyles(metadata.templates),
        }),
      }),
      files: readPorts.files,
      text: readPorts.text,
      textSearch: readPorts.textSearch,
      resources: resourcePorts.resources,
      resourceInspect: resourcePorts.resourceInspect,
      scene: {
        getSnapshot: (): ProjectAgentSceneSnapshot | null => {
          const current = documentStore.getCurrentSceneDocumentSnapshot();
          return current ? { document: current, version: documentStore.version } : null;
        },
      },
      validation: {
        validate: validateAuthoringGate,
      },
    };

    let workspaceRef: HeadlessProjectWorkspace | null = null;
    let persistedSource: unknown = parsedScene;
    const projectAgentWritePorts: ProjectAgentWritePorts = {
      dialogueDefaults: { getDialogueDefaults: () => metadata.templates },
      scene: {
        getSnapshot: () => projectAgentReadPorts.scene.getSnapshot(),
      },
      validation: {
        validate: validateAuthoringGate,
      },
      authoring: {
        commit: async (request) => {
          if (workspaceRef?.activeDryRun) {
            return { version: documentStore.version + 1 };
          }
          const reconciled = compatibleSession.reconcileForSave(request.candidate);
          let serialized: string;
          try {
            serialized = await writeJsonFileAtomic(sceneAbsPath, reconciled);
          } catch (error) {
            compatibleSession.replaceSource(persistedSource);
            throw error;
          }
          persistedSource = reconciled;
          documentStore._replaceCurrentSceneDocumentSnapshot(compatibleSession.projection);
          if (workspaceRef) {
            workspaceRef.currentRevision = computeRevisionHash(serialized);
          }
          return { version: documentStore.version };
        },
      },
    };

    const taskState = new ProjectAgentTaskState();
    taskState.bindSceneRead(document, documentStore.version);

    const toolRegistry = new ProjectAgentToolRegistry({
      readPorts: projectAgentReadPorts,
      writePorts: projectAgentWritePorts,
      taskState,
      registerReadImage: false,
      registerTerminal: false,
    });
    toolRegistry.setPerformanceCatalogResolver(
      createProjectAgentPerformanceCatalogResolver({
        getSceneSnapshot: () => documentStore.getCurrentSceneDocumentSnapshot(),
        catalog: performanceCatalog,
        profileProvider: performanceProfiles,
        sourceRevision: performanceRevision,
      }),
    );

    const workspace = new HeadlessProjectWorkspace({
      projectDir,
      projectFilePath,
      metadata,
      sceneRelPath: requestedRel,
      sceneAbsPath,
      documentStore,
      toolRegistry,
      validateAuthoringGate,
      initialRevision,
    });
    workspaceRef = workspace;
    return workspace;
  }

  /** Dispatch a registered domain tool (catalog query or semantic authoring transaction). */
  async dispatchTool(
    name: ProjectAgentToolName,
    args: unknown,
    writeOptions: HeadlessWriteOptions = {},
  ): Promise<
    | { readonly ok: true; readonly result: AgentToolResult<unknown>; readonly dryRun: boolean; readonly sceneRevision: string }
    | {
      readonly ok: false;
      readonly code: 'revision_conflict' | 'scene_not_found' | 'invalid_scene';
      readonly message: string;
      readonly expectedRevision?: string;
      readonly actualRevision?: string;
    }
  > {
    const run = async (): Promise<
      | { readonly ok: true; readonly result: AgentToolResult<unknown>; readonly dryRun: boolean; readonly sceneRevision: string }
      | {
        readonly ok: false;
        readonly code: 'revision_conflict' | 'scene_not_found' | 'invalid_scene';
        readonly message: string;
        readonly expectedRevision?: string;
        readonly actualRevision?: string;
      }
    > => {
      const isWrite = name === 'applyAuthoringTransaction';
      if (isWrite) {
        const conflict = await this.checkExpectedRevision(writeOptions.expectedRevision);
        if (conflict) return conflict;
        const current = this.getDocument();
        this.toolRegistry.taskState.bindSceneRead(current, this.documentStore.version);
      }

      const dryRun = isWrite && writeOptions.dryRun === true;
      const previousBinding = dryRun ? this.toolRegistry.taskState.getSceneBinding() : null;
      this.activeDryRun = dryRun;
      try {
        await this.toolRegistry.captureSceneSnapshot();
        const result = await this.toolRegistry.dispatch(name, args);
        return {
          ok: true,
          result,
          dryRun,
          sceneRevision: this.currentRevision,
        };
      } finally {
        this.activeDryRun = false;
        this.toolRegistry.clearSceneReadGroup();
        if (dryRun && previousBinding) {
          this.toolRegistry.taskState.bindSceneRead(previousBinding.document, previousBinding.version);
        }
      }
    };

    const previous = this.dispatchQueue;
    let releaseQueue!: () => void;
    this.dispatchQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      releaseQueue();
    }
  }

  /** Run the full strict authoring gate (schema + semantic + compiler + disk resources + Live2D catalog). */
  async validateFull(): Promise<{
    readonly valid: boolean;
    readonly errorCount: number;
    readonly warningCount: number;
    readonly diagnostics: readonly AgentValidateSceneDiagnostic[];
    readonly sceneRevision: string;
  }> {
    const diagnostics = await this.validateAuthoringGate(this.getDocument());
    const errorCount = diagnostics.filter((item) => item.severity === 'error').length;
    const warningCount = diagnostics.filter((item) => item.severity === 'warning').length;
    return {
      valid: errorCount === 0,
      errorCount,
      warningCount,
      diagnostics,
      sceneRevision: this.currentRevision,
    };
  }

  /** Compile the active scene into timeline actions and return a structured summary. */
  compileSummary(includeActions = false): HeadlessCompileSummary {
    const document = this.getDocument();
    const compiled = sceneStatementCompiler.compile(document);
    const actionCountsByType: Record<string, number> = {};
    for (const action of compiled.actions) {
      actionCountsByType[action.action] = (actionCountsByType[action.action] ?? 0) + 1;
    }
    const companionCount = document.statements.reduce(
      (sum, statement) => sum + (statement.companions?.length ?? 0),
      0,
    );
    return {
      sceneId: document.sceneId,
      title: document.meta.title,
      durationSeconds: compiled.durationSeconds,
      statementCount: document.statements.length,
      companionCount,
      compiledActionCount: compiled.actions.length,
      actionCountsByType,
      characterIds: (document.meta.characters ?? []).map((character) => character.id),
      ...(includeActions ? { actions: compiled.actions } : {}),
    };
  }

  private async checkExpectedRevision(
    expectedRevision: string | undefined,
  ): Promise<
    | {
      readonly ok: false;
      readonly code: 'revision_conflict' | 'scene_not_found' | 'invalid_scene';
      readonly message: string;
      readonly expectedRevision?: string;
      readonly actualRevision?: string;
    }
    | null
  > {
    if (!expectedRevision) return null;
    if (this.currentRevision !== expectedRevision) {
      return {
        ok: false,
        code: 'revision_conflict',
        message: `In-memory scene revision mismatch: expected "${expectedRevision}", loaded "${this.currentRevision}"`,
        expectedRevision,
        actualRevision: this.currentRevision,
      };
    }
    let diskContent: string;
    try {
      diskContent = await fs.readFile(this.sceneAbsPath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'scene_not_found' : 'invalid_scene';
      return {
        ok: false,
        code,
        message: code === 'scene_not_found'
          ? `Scene file no longer exists at "${this.sceneRelPath}"`
          : `Scene file is unreadable: ${messageOf(error)}`,
      };
    }
    const actualRevision = computeRevisionHash(diskContent);
    if (actualRevision !== expectedRevision) {
      return {
        ok: false,
        code: 'revision_conflict',
        message: `Scene revision mismatch: expected "${expectedRevision}", actual "${actualRevision}"`,
        expectedRevision,
        actualRevision,
      };
    }
    return null;
  }

  static async createProject(options: CreateHeadlessProjectOptions): Promise<
    | {
      readonly ok: true;
      readonly projectDir: string;
      readonly projectFilePath: string;
      readonly project: ProjectMetadata;
      readonly scenePath: string;
    }
    | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    const projectDir = path.resolve(options.projectDir);
    const fileAccess = new NodeFileAccess();
    const externalMounts = [...(options.externalMounts ?? [])];
    const session = new ProjectSession();
    const resources = new ProjectResourceService(
      fileAccess,
      new ProjectPathResolver(null),
      () => externalMounts,
      () => session.getCurrentProject(),
    );
    const discovered = await discoverWorkspacePackages(
      fileAccess,
      projectDir,
      externalMounts,
      options.libraryRoot,
    );
    if (discovered.issues.length > 0) {
      return {
        ok: false,
        code: 'invalid_template_packages',
        message: discovered.issues.map((issue) => issue.message).join('; '),
      };
    }

    const workspaceService = new ProjectWorkspaceService(
      fileAccess,
      resources,
      session,
      () => undefined,
      () => discovered.packages,
    );

    let initialScene;
    if (options.sceneRelPath !== undefined) {
      const contained = resolveContainedScenePath(projectDir, options.sceneRelPath);
      if (!contained.ok) return { ok: false, code: 'invalid_arguments', message: contained.message };
      const { sceneRelPath, sceneAbsPath } = contained;
      if (!sceneRelPath.endsWith('.json') || /^project\.json(?:\/|$)/i.test(sceneRelPath)) {
        return { ok: false, code: 'invalid_arguments', message: 'Expected a scene .json path distinct from project.json' };
      }
      await fileAccess.ensureDir(projectDir);
      const checked = await ensureContainedScenePath(projectDir, sceneAbsPath);
      if (!checked.ok) return { ok: false, code: 'invalid_arguments', message: checked.message };
      if (!options.overwrite && await fileAccess.exists(sceneAbsPath)) {
        return { ok: false, code: 'scene_already_exists', message: `Scene file already exists at "${sceneRelPath}"` };
      }
      initialScene = {
        path: sceneRelPath,
        id: options.sceneId?.trim() || 'main',
        title: options.title?.trim() || path.basename(sceneRelPath, '.json'),
      };
    }

    const result = await workspaceService.createProjectAt(
      projectDir,
      options.name ?? 'AeonStagery Project',
      {
        initialScene,
        ...(options.videoFormat ? { videoFormat: options.videoFormat } : {}),
        ...(options.templates ? { templates: options.templates } : {}),
      },
    );

    if (!result.success) {
      return { ok: false, code: 'project_create_failed', message: result.error };
    }

    return {
      ok: true,
      projectDir: result.project.rootPath,
      projectFilePath: result.project.projectFilePath,
      project: result.project.metadata,
      scenePath: result.scenePath,
    };
  }

  static async updateVideoFormat(options: {
    readonly projectDir: string;
    readonly videoFormat: Partial<ProjectVideoFormat>;
    readonly externalMounts?: readonly ExternalLibraryMount[];
    readonly libraryRoot?: string;
  }): Promise<
    | { readonly ok: true; readonly videoFormat: ProjectVideoFormat; readonly project: ProjectMetadata }
    | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    const projectDir = path.resolve(options.projectDir);
    const fileAccess = new NodeFileAccess();
    const externalMounts = [...(options.externalMounts ?? [])];
    const session = new ProjectSession();
    const resources = new ProjectResourceService(
      fileAccess,
      new ProjectPathResolver(null),
      () => externalMounts,
      () => session.getCurrentProject(),
    );
    const discovered = await discoverWorkspacePackages(
      fileAccess,
      projectDir,
      externalMounts,
      options.libraryRoot,
    );
    if (discovered.issues.length > 0) {
      return {
        ok: false,
        code: 'invalid_template_packages',
        message: discovered.issues.map((issue) => issue.message).join('; '),
      };
    }
    const workspaceService = new ProjectWorkspaceService(
      fileAccess,
      resources,
      session,
      () => undefined,
      () => discovered.packages,
    );

    const opened = await workspaceService.openProjectAt(projectDir);
    if (!opened.success) {
      return { ok: false, code: 'invalid_project', message: opened.error };
    }
    const existingFormat = opened.project.metadata.videoFormat ?? DEFAULT_VIDEO_FORMAT;
    const mergedFormat: ProjectVideoFormat = {
      width: options.videoFormat.width ?? existingFormat.width,
      height: options.videoFormat.height ?? existingFormat.height,
      fps: options.videoFormat.fps ?? existingFormat.fps,
    };
    const updated = await workspaceService.updateVideoFormat(mergedFormat);
    if (!updated.success) {
      return { ok: false, code: 'video_format_invalid', message: updated.error };
    }
    return {
      ok: true,
      videoFormat: updated.project.metadata.videoFormat ?? DEFAULT_VIDEO_FORMAT,
      project: updated.project.metadata,
    };
  }

  static async createScene(options: CreateHeadlessSceneOptions): Promise<
    | {
      readonly ok: true;
      readonly sceneRelPath: string;
      readonly sceneAbsPath: string;
      readonly sceneId: string;
      readonly entryId: string;
      readonly title: string;
      readonly sceneRevision: string;
    }
    | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    const projectDir = path.resolve(options.projectDir);
    const contained = resolveContainedScenePath(projectDir, options.sceneRelPath);
    if (!contained.ok || !contained.sceneRelPath.endsWith('.json')) {
      return {
        ok: false,
        code: 'invalid_arguments',
        message: contained.ok
          ? 'sceneRelPath must end with ".json"'
          : contained.message,
      };
    }
    const { sceneRelPath, sceneAbsPath } = contained;

    const fileAccess = new NodeFileAccess();
    const externalMounts = [...(options.externalMounts ?? [])];
    const session = new ProjectSession();
    const resources = new ProjectResourceService(
      fileAccess,
      new ProjectPathResolver(null),
      () => externalMounts,
      () => session.getCurrentProject(),
    );

    let project: ProjectState;
    try {
      project = await resources.loadProject(projectDir);
    } catch (error) {
      return { ok: false, code: 'invalid_project', message: messageOf(error) };
    }

    const realContained = await ensureContainedScenePath(projectDir, sceneAbsPath);
    if (!realContained.ok) {
      return { ok: false, code: 'invalid_arguments', message: realContained.message };
    }

    const existedBefore = await fileAccess.exists(sceneAbsPath);
    if (!options.overwrite && existedBefore) {
      return {
        ok: false,
        code: 'scene_already_exists',
        message: `Scene file already exists at "${sceneRelPath}" (pass --overwrite to replace)`,
      };
    }

    const discovered = await discoverWorkspacePackages(
      fileAccess,
      projectDir,
      externalMounts,
      options.libraryRoot,
    );
    if (discovered.issues.length > 0) {
      return {
        ok: false,
        code: 'invalid_template_packages',
        message: discovered.issues.map((issue) => issue.message).join('; '),
      };
    }

    const title = options.title?.trim() || path.basename(sceneRelPath, '.json');
    const scene = createTemplateInitializedScene(title, {
      templateConfiguration: project.metadata.templates,
      templatePackages: discovered.packages,
    });
    let finalScene: CurrentSceneDocument;
    try {
      finalScene = options.sceneId
        ? sceneDocumentCodec.parseAndValidate({ ...scene, sceneId: options.sceneId })
        : scene;
    } catch (error) {
      return {
        ok: false,
        code: 'invalid_arguments',
        message: `Invalid sceneId "${options.sceneId}": ${messageOf(error)}`,
      };
    }

    const existingEntry = project.metadata.scenes.find(
      (entry) => normalizeProjectRelative(entry.path) === sceneRelPath,
    );
    const shouldRegister = options.registerInProject !== false && !existingEntry;
    const previousContent = shouldRegister && existedBefore
      ? await fs.readFile(sceneAbsPath, 'utf8')
      : null;

    const serialized = await writeJsonFileAtomic(sceneAbsPath, finalScene);
    const sceneRevision = computeRevisionHash(serialized);

    let entryId = existingEntry?.id;
    if (shouldRegister) {
      const existingIds = new Set(project.metadata.scenes.map((entry) => entry.id));
      entryId = deriveSceneEntryId(sceneRelPath, existingIds);
      try {
        await resources.saveProjectMetadata(project, {
          ...project.metadata,
          scenes: [
            ...project.metadata.scenes,
            { id: entryId, name: title, path: sceneRelPath },
          ],
        });
      } catch (error) {
        if (previousContent !== null) {
          const restorePath = `${sceneAbsPath}.${process.pid}.${Date.now()}.restore.tmp`;
          await fs.writeFile(restorePath, previousContent, 'utf8')
            .then(() => fs.rename(restorePath, sceneAbsPath))
            .catch(async () => {
              await fs.rm(restorePath, { force: true }).catch(() => undefined);
            });
        } else if (!existedBefore) {
          await fs.rm(sceneAbsPath, { force: true }).catch(() => undefined);
        }
        return {
          ok: false,
          code: 'project_update_failed',
          message: `Failed to register scene in project.json: ${messageOf(error)}`,
        };
      }
    }

    return {
      ok: true,
      sceneRelPath,
      sceneAbsPath,
      sceneId: finalScene.sceneId,
      entryId: entryId ?? finalScene.sceneId,
      title,
      sceneRevision,
    };
  }
}
