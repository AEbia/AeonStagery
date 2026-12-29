import type { ExportAdapter } from '../../api/adapters/ExportAdapter';
import type { IProjectOpenWorkflow } from '../../api/interfaces/IProjectOpenWorkflow';
import type { ISceneFileService } from '../../api/interfaces/ISceneFileService';
import type {
  AppControlCancelResult, AppControlIpcRequest, AppControlIpcResponse, AppControlOpenResult,
  AppControlReloadResult, AppControlRenderResult, AppControlStatusResult,
} from '../../api/types/app-control';
import type { ExportConfig } from '../../api/types/export';
import type { ProjectState } from '../../api/types/project';
import type { ValidationIssue } from '../../api/types/validation';
import { DEFAULT_VIDEO_FORMAT } from '../../api/types/video-format';
import type { AeonStageryElectronAPI } from '../../api/types/window';
import { ControlError, readPayload, renderConfig, requiredString, sceneRelativePath, snapshotOptions } from './AppControlRequests';
import { captureSnapshots, ensureDirectory } from './SnapshotCapture';

export interface AppControlRendererDependencies {
  projectWorkspace: { getCurrentProject(): ProjectState | null };
  projectOpenWorkflow: Pick<IProjectOpenWorkflow, 'openProjectAndLoadDefaultScene'>;
  sceneFile: Pick<ISceneFileService, 'loadFromPath'>;
  document: {
    readonly filePath: string | null;
    getCurrentSceneDocumentView(): { readonly sceneId: string } | null;
  };
  playback: { getDuration(): number };
  live2D: { listCharacters(): string[]; waitForAllLoaded(): Promise<void> };
  exportAdapter: Pick<ExportAdapter, 'export' | 'captureFrames'>;
  electronAPI: {
    fs: Pick<AeonStageryElectronAPI['fs'], 'realpath' | 'ensureDir' | 'writeFile'>;
    path: Pick<AeonStageryElectronAPI['path'], 'join' | 'dirname' | 'relative'>;
    live2dRuntime?: Pick<NonNullable<AeonStageryElectronAPI['live2dRuntime']>, 'getAvailability'>;
  };
}

type ExclusiveOperation = NonNullable<AppControlStatusResult['activeOperation']>;

export class AppControlRendererBridge {
  private active: { operation: ExclusiveOperation; controller: AbortController } | null = null;

  constructor(private readonly deps: AppControlRendererDependencies) {}

  async execute({ requestId, action, payload }: AppControlIpcRequest): Promise<AppControlIpcResponse> {
    try {
      if (action === 'status') return { requestId, ok: true, data: await this.status() };
      if (action === 'cancel') return { requestId, ok: true, data: this.cancel() };
      if (this.active) throw new ControlError('busy', `Already running ${this.active.operation}.`);

      const controller = new AbortController();
      this.active = { operation: action, controller };
      try {
        const data = await this.run(action, readPayload(payload), controller.signal);
        return { requestId, ok: true, data };
      } finally {
        this.active = null;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof ControlError ? error.code
        : error instanceof Error && error.name === 'AbortError' ? 'cancelled' : `${action}_failed`;
      return { requestId, ok: false, error: { code, message } };
    }
  }

  cancel(): AppControlCancelResult {
    const active = this.active;
    active?.controller.abort();
    return { cancelled: !!active, activeOperation: active?.operation ?? null };
  }

  private async status(): Promise<AppControlStatusResult> {
    const { projectWorkspace, document, playback, live2D, electronAPI } = this.deps;
    const project = projectWorkspace.getCurrentProject();
    const scene = document.getCurrentSceneDocumentView();
    return {
      ready: true, headless: false, busy: !!this.active, activeOperation: this.active?.operation ?? null,
      projectDir: project?.rootPath ?? null, projectName: project?.metadata.name ?? null,
      scenePath: scene ? document.filePath : null, sceneId: scene?.sceneId ?? null,
      durationSeconds: scene ? playback.getDuration() : null,
      videoFormat: project ? project.metadata.videoFormat ?? DEFAULT_VIDEO_FORMAT : null,
      loadedCharacterIds: live2D.listCharacters(),
      live2dAvailable: await electronAPI.live2dRuntime?.getAvailability().catch(() => null) ?? null,
    };
  }

  private async run(action: ExclusiveOperation, payload: Record<string, unknown>, signal: AbortSignal) {
    if (action === 'open') {
      return this.open(requiredString(payload.projectDir, 'projectDir'), sceneRelativePath(payload.sceneRelPath), signal);
    }
    const { projectWorkspace, document, playback, exportAdapter, electronAPI } = this.deps;
    const project = projectWorkspace.getCurrentProject();
    const format = project?.metadata.videoFormat ?? DEFAULT_VIDEO_FORMAT;
    if (!document.getCurrentSceneDocumentView()) throw new ControlError('no_scene_loaded', 'No scene loaded.');
    switch (action) {
      case 'reload': {
        if (!project || !document.filePath) throw new ControlError('no_scene_loaded', 'No project scene loaded.');
        const relative = sceneRelativePath(payload.sceneRelPath);
        const path = relative ? await this.resolveScene(project.rootPath, relative) : document.filePath;
        return this.loadScene(path, signal);
      }
      case 'snapshot':
        return captureSnapshots(snapshotOptions(payload, format), exportAdapter, electronAPI, signal);
      case 'render':
        return this.render(renderConfig(payload, format, playback.getDuration()), signal);
    }
  }

  private async resolveScene(root: string, relative: string): Promise<string> {
    const { fs, path } = this.deps.electronAPI;
    const candidate = await path.join(root, relative);
    // Check the actual file as well as the lexical path, including directory symlinks.
    const [directory, file] = await Promise.all([fs.realpath(root), fs.realpath(candidate)]);
    if (!directory.success || !directory.data || !file.success || !file.data) {
      throw new ControlError('scene_not_found', directory.error || file.error || `Cannot resolve ${candidate}.`);
    }
    const resolved = await path.relative(directory.data, file.data);
    if (!resolved || /^(?:\.\.(?:[\\/]|$)|[\\/]|[a-z]:)/i.test(resolved)) {
      throw new ControlError('invalid_argument', 'sceneRelPath resolves outside the project.');
    }
    return candidate;
  }

  private async open(projectDir: string, relative: string | undefined, signal: AbortSignal): Promise<AppControlOpenResult> {
    // Reject an invalid override before replacing the current editor workspace.
    const override = relative ? await this.resolveScene(projectDir, relative) : undefined;
    signal.throwIfAborted();
    const result = await this.deps.projectOpenWorkflow.openProjectAndLoadDefaultScene(projectDir);
    signal.throwIfAborted();
    if (!result.success || !result.project || !result.scenePath) {
      throw new ControlError('open_failed', result.error || 'Failed to load the project.');
    }
    const { rootPath, metadata } = result.project;
    const scene = override && await this.deps.electronAPI.path.relative(result.scenePath, override)
      ? await this.loadScene(override, signal)
      : await this.sceneResult(result.scenePath, result.issues ?? [], signal);
    return { ...scene, projectDir: rootPath, projectName: metadata.name };
  }

  private async loadScene(path: string, signal: AbortSignal): Promise<AppControlReloadResult> {
    signal.throwIfAborted();
    const result = await this.deps.sceneFile.loadFromPath(path);
    signal.throwIfAborted();
    if (!result.success) {
      if ('cancelled' in result) throw new ControlError('cancelled', 'Scene load cancelled.');
      throw new Error(result.error);
    }
    return this.sceneResult(result.path, result.issues, signal);
  }

  private async sceneResult(scenePath: string, issues: readonly ValidationIssue[], signal: AbortSignal): Promise<AppControlReloadResult> {
    signal.throwIfAborted();
    await this.deps.live2D.waitForAllLoaded();
    signal.throwIfAborted();
    const scene = this.deps.document.getCurrentSceneDocumentView();
    if (!scene) throw new ControlError('no_scene_loaded', 'No scene loaded.');
    return {
      scenePath, sceneId: scene.sceneId, durationSeconds: this.deps.playback.getDuration(),
      errorCount: issues.filter(issue => issue.severity === 'error').length,
      warningCount: issues.filter(issue => issue.severity === 'warning').length,
    };
  }

  private async render(config: ExportConfig, signal: AbortSignal): Promise<AppControlRenderResult> {
    const { electronAPI, exportAdapter } = this.deps;
    const directory = await electronAPI.path.dirname(config.outputPath);
    signal.throwIfAborted();
    await ensureDirectory(electronAPI, directory);
    signal.throwIfAborted();
    const result = await exportAdapter.export(config, () => {}, signal);
    if (result.cancelled) throw new ControlError('cancelled', 'Render cancelled.');
    if (!result.success) throw new ControlError('render_failed', result.error || 'Video export failed.');
    return {
      outputPath: result.outputPath ?? config.outputPath, durationSeconds: config.rangeEnd - config.rangeStart,
      width: config.width, height: config.height, fps: config.fps,
      ...(result.encoding && { encodingInfo: result.encoding }),
      ...(result.encoding?.fallbackReason && { fallbackReason: result.encoding.fallbackReason }),
    };
  }
}
