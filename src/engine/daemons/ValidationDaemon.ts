import { DocumentStore } from '../../ui/store/DocumentStore';
import { ValidationStore } from '../../ui/store/ValidationStore';
import { ProjectResourceService } from '../../services/io/ProjectResourceService';
import type { ResourceResolution } from '../../api/types/project';
import { ProjectResourceResolutionError } from '../../api/types/project';
import type { ValidationIssue } from '../../api/types/validation';
import { Live2DPerformanceCatalog, type PerformanceCatalogSnapshot, type PerformanceSelectionResult } from '../../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext, type PerformanceSceneEvent } from '../../services/live2d/PerformanceSceneContext';
import { createFileAccessForCapability, getWindowElectronCapability } from '../../services/platform/ElectronCapability';
import type { CurrentSceneDocument, SceneStatement } from '../../api/types/semantic-scene';
import { sceneStatementDefinitionRegistry, validateSemanticSceneStructure } from '../../services/semantic-scene';
import { isValidImageSize, type ImageSize } from '../EnvironmentFrameCoverage';
import { prepareSemanticSceneCameraCoverage, type PreparedCameraCoverageValidation } from '../../services/semantic-scene/SemanticSceneValidator';
import { DEFAULT_VIDEO_FORMAT } from '../../api/types/video-format';
import type { ProjectSession } from '../../services/io/ProjectSession';

interface AssetCacheEntry {
  exists: boolean;
  /** Structured mount resolution when the reference is an external mount. */
  resolution: ResourceResolution | null;
  checkedAt: number;
}

export class ValidationDaemon {
  private documentStore: DocumentStore;
  private validationStore: ValidationStore;
  private projectResources: ProjectResourceService;
  private getBasePath: () => string;
  private readonly performanceCatalog: Pick<Live2DPerformanceCatalog, 'createReadSession' | 'resolveSelection'>;

  private assetCache: Map<string, AssetCacheEntry> = new Map();
  private imageSizeCache = new Map<string, Promise<ImageSize | undefined>>();
  private imageSizeLoads = new Map<Promise<ImageSize | undefined>, () => void>();
  private asyncRequest: object | null = null;
  private coverageRequest: object | null = null;
  private coverageValidation: PreparedCameraCoverageValidation | null = null;
  private coverageKey: string | null = null;
  private coveragePromise: Promise<void> | null = null;
  private coverageComplete = false;
  private isRunning: boolean = false;
  private unsubscribeStore: (() => void) | null = null;
  private unsubscribeProject: (() => void) | null = null;
  private asyncTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private lastVersion: number = -1;

  constructor(
    documentStore: DocumentStore,
    validationStore: ValidationStore,
    projectResources: ProjectResourceService,
    getBasePath: () => string,
    performanceCatalog?: Pick<Live2DPerformanceCatalog, 'createReadSession' | 'resolveSelection'>,
    private projectChanges?: Pick<ProjectSession, 'subscribe'>,
  ) {
    this.documentStore = documentStore;
    this.validationStore = validationStore;
    this.projectResources = projectResources;
    this.getBasePath = getBasePath;
    const files = createFileAccessForCapability(getWindowElectronCapability());
    this.performanceCatalog = performanceCatalog ?? new Live2DPerformanceCatalog(
      { readFile: path => files.readFile(path) }, reference => this.resolveProjectAwarePath(reference),
    );
  }

  /** Start the validation daemon and register listeners */
  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;

    // 1. Subscribe to document store changes
    this.unsubscribeStore = this.documentStore.subscribe(() => {
      this.handleDocumentChange();
    });
    this.unsubscribeProject = this.projectChanges?.subscribe(() => {
      this.clearAssetCache();
      this.triggerAsyncValidation();
    }) ?? null;

    // 2. Register global Window Focus listener
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.handleWindowFocus);
    }

    // Initial run
    this.handleDocumentChange();
  }

  /** Stop the daemon and cleanup resources */
  dispose(): void {
    this.isRunning = false;
    this.asyncRequest = null;
    this.invalidateCameraCoverage();
    this.unsubscribeProject?.();
    this.unsubscribeProject = null;
    if (this.unsubscribeStore) {
      this.unsubscribeStore();
      this.unsubscribeStore = null;
    }
    if (this.asyncTimeoutId) {
      clearTimeout(this.asyncTimeoutId);
      this.asyncTimeoutId = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this.handleWindowFocus);
    }
    this.assetCache.clear();
    this.imageSizeCache.clear();
    for (const cancel of this.imageSizeLoads.values()) cancel();
    this.validationStore._setLoading(false);
  }

  /** Clear all asset I/O caches. Catalog queries always read fresh. */
  clearAssetCache(): void {
    this.assetCache.clear();
    this.imageSizeCache.clear();
    for (const cancel of this.imageSizeLoads.values()) cancel();
    this.invalidateCameraCoverage();
    console.log('[ValidationDaemon] Asset caches cleared.');
  }

  /** Trigger Stage 2 validation immediately without debouncing */
  triggerAsyncValidation(): void {
    if (this.asyncTimeoutId) {
      clearTimeout(this.asyncTimeoutId);
      this.asyncTimeoutId = null;
    }
    this.runAsyncValidation();
  }

  private handleDocumentChange(): void {
    if (!this.isRunning) return;
    const semanticDocument = this.documentStore.getCurrentSceneDocumentSnapshot();
    const version = this.documentStore.version;

    if (version === this.lastVersion) return;
    this.lastVersion = version;
    if (!semanticDocument) {
      this.invalidateCameraCoverage();
      this.asyncRequest = null;
      if (this.asyncTimeoutId) clearTimeout(this.asyncTimeoutId);
      this.asyncTimeoutId = null;
      this.validationStore._setLoading(false);
      return;
    }

    // ─── Stage 1: Fast CPU Synchronous Validation ──────────────────
    // Executes in microseconds, immediately updates Store so red borders appear instantly
    this.validationStore._setSourceIssues('structure', validateSemanticSceneStructure(semanticDocument));
    this.updateCameraCoverage(semanticDocument);

    // ─── Stage 2: Background I/O Async Checks (Debounced) ──────────
    // Debounce to prevent heavy disk checks during high frequency timeline dragging/typing
    if (this.asyncTimeoutId) {
      clearTimeout(this.asyncTimeoutId);
    }
    this.asyncTimeoutId = setTimeout(() => {
      this.asyncTimeoutId = null;
      void this.runSemanticAsyncValidation(semanticDocument);
    }, 400);
  }

  private handleWindowFocus = (): void => {
    if (!this.isRunning || !this.documentStore.getCurrentSceneDocumentSnapshot()) return;
    console.log('[ValidationDaemon] Window focused. Flushing caches and re-checking files...');
    this.clearAssetCache();
    this.triggerAsyncValidation();
  };

  /** Execute async asset checks; results update only the `scene-assets` slice. */
  private async runAsyncValidation(): Promise<void> {
    const semanticDocument = this.documentStore.getCurrentSceneDocumentSnapshot();
    if (!semanticDocument) return;
    await this.runSemanticAsyncValidation(semanticDocument);
  }

  private async runSemanticAsyncValidation(document: CurrentSceneDocument): Promise<void> {
    const asyncRequest = {};
    this.asyncRequest = asyncRequest;
    const version = this.documentStore.version;
    const project = this.projectResources.getCurrentProject();
    const isCurrent = () => this.isRunning && this.asyncRequest === asyncRequest
      && this.documentStore.version === version && this.projectResources.getCurrentProject() === project;
    this.validationStore._setLoading(true);
    this.updateCameraCoverage(document);
    const coverage = this.runCameraCoverage();
    try {
      const issues: ValidationIssue[] = [];
      const assetChecks: Array<Promise<void>> = [];
      const visit = (statement: SceneStatement, sourceId = statement.id) => {
        for (const asset of sceneStatementDefinitionRegistry.collectAssetReferences(statement)) {
          assetChecks.push((async () => {
            const probe = await this.probeAsset(asset.value);
            if (probe.exists) return;
            // A whole missing library (unbound / stale root / unreadable) is
            // surfaced once per mount by the project dependency scan;
            // repeating it per statement produced dozens of generic
            // "资源不存在" rows before.
            if (probe.unreadable || isAggregateMountStatus(probe.resolution)) return;
            issues.push({
              severity: 'error',
              code: 'resource.missing',
              message: probe.resolution?.status === 'asset-missing'
                ? `外部资源库中的资源不存在: "${probe.resolution.mountId}/${probe.resolution.relativePath}"`
                : probe.resolution?.status === 'invalid-reference'
                  ? `资源引用无效: ${asset.value}`
                  : `资源不存在: ${asset.value}`,
              actionId: sourceId,
              actionType: statement.type,
              location: `scene.statements["${sourceId}"].params`,
            });
          })());
        }
      };
      for (const statement of document.statements) {
        visit(statement);
        for (const companion of statement.companions ?? []) {
          visit({ id: companion.id, time: statement.time, type: companion.type, params: companion.params } as SceneStatement, statement.id);
        }
      }
      await Promise.all(assetChecks);
      if (!isCurrent()) return;
      for (const character of document.meta.characters ?? []) {
        if (character.model) {
          const probe = await this.probeAsset(character.model);
          if (!probe.exists && !probe.unreadable && !isAggregateMountStatus(probe.resolution)) {
            issues.push({
              severity: 'error', code: 'resource.missing',
              message: `角色 "${character.id}" 的 Live2D 配置文件不存在: "${character.model}"`,
            });
          }
        }
        for (const variant of character.variants ?? []) {
          const probe = await this.probeAsset(variant.model);
          if (!probe.exists && !probe.unreadable && !isAggregateMountStatus(probe.resolution)) {
            issues.push({
              severity: 'error', code: 'resource.missing',
              message: `角色 "${character.id}" 的变体模型不存在: "${variant.model}"`,
            });
          }
        }
      }

      const context = new PerformanceSceneContext(document);
      const performanceSession = this.performanceCatalog.createReadSession();
      for (const event of context.events) {
        if (event.source.type !== 'characterPerformance') continue;
        const { motion, expression } = event.source.params;
        // Custom tracks are self-contained; derivedFrom is provenance only.
        const selections = [
          ...(motion && motion.kind === 'resource' && motion.key ? [{ kind: 'motion' as const, key: motion.key }] : []),
          ...(expression ? [{ kind: 'expression' as const, key: expression }] : []),
        ];
        if (!selections.length) continue;
        const snapshot = await performanceSession.query({ context, locator: event.locator, purpose: 'apply' });
        if (!isCurrent()) return;
        if (snapshot.status === 'failed' && snapshot.position.ok && snapshot.position.value.model) {
          const probe = await this.probeAsset(snapshot.position.value.model);
          // Missing files and unbound mounts already have their own diagnostics.
          if (!probe.exists) continue;
        }
        for (const selection of selections) {
          const result = await performanceSession.resolveAuthoredSelection(snapshot, { kind: 'saved', resourceKind: selection.kind, key: selection.key });
          if (!result.ok) appendPerformanceSelectionIssue(issues, event, selection, snapshot, result);
          if (!result.ok && result.reason === 'failed') break;
        }
      }
      if (isCurrent()) this.validationStore._setSourceIssues('scene-assets', issues);
      await coverage;
    } catch (error) {
      console.error('[ValidationDaemon] Semantic validation failed:', error);
    } finally {
      if (this.asyncRequest === asyncRequest) this.validationStore._setLoading(false);
    }
  }

  private invalidateCameraCoverage(): void {
    this.coverageRequest = null;
    this.coveragePromise = null;
    this.coverageComplete = false;
    this.coverageKey = null;
    this.coverageValidation = null;
    this.validationStore._setSourceIssues('camera-coverage', []);
  }

  private updateCameraCoverage(document: CurrentSceneDocument): void {
    const validation = prepareSemanticSceneCameraCoverage(document);
    const format = this.projectResources.getCurrentProject()?.metadata?.videoFormat ?? DEFAULT_VIDEO_FORMAT;
    const key = validation ? JSON.stringify([validation.key, format.width, format.height, format.fps, this.getBasePath()]) : null;
    if (key === this.coverageKey) return;
    this.invalidateCameraCoverage();
    this.coverageKey = key;
    this.coverageValidation = validation;
  }

  private runCameraCoverage(): Promise<void> {
    if (this.coveragePromise) return this.coveragePromise;
    const validation = this.coverageValidation;
    if (!validation || this.coverageComplete || !this.isRunning) return Promise.resolve();
    const request = {};
    this.coverageRequest = request;
    const isCurrent = () => this.isRunning && this.coverageRequest === request;
    const format = this.projectResources.getCurrentProject()?.metadata?.videoFormat ?? DEFAULT_VIDEO_FORMAT;
    this.coveragePromise = (async () => {
      try {
        const imageSizes = new Map<string, ImageSize>();
        let next = 0;
        // A single global load budget also bounds old jobs still awaiting I/O.
        await Promise.all(Array.from({ length: Math.min(4, validation.imagePaths.length) }, async () => {
          while (isCurrent() && next < validation.imagePaths.length) {
            const path = validation.imagePaths[next++];
            const size = await this.getImageSize(path, isCurrent);
            if (size) imageSizes.set(path, size);
          }
        }));
        if (!isCurrent()) return;
        const issues = await validation.validate({
          environmentImageSize: path => imageSizes.get(path), cameraReferenceSize: format, cameraSampleFps: format.fps,
        }, isCurrent);
        if (!isCurrent()) return;
        this.coverageComplete = imageSizes.size === validation.imagePaths.length;
        this.validationStore._setSourceIssues('camera-coverage', issues);
      } catch (error) {
        console.error('[ValidationDaemon] Camera coverage validation failed:', error);
      } finally {
        if (isCurrent()) this.coveragePromise = null;
      }
    })();
    return this.coveragePromise;
  }

  private async getImageSize(path: string, isCurrent: () => boolean): Promise<ImageSize | undefined> {
    if (typeof Image === 'undefined') return undefined;
    try {
      const remote = /^(https?:|data:|blob:)/i.test(path);
      const resolved = remote ? path : await this.resolveProjectAwarePath(path);
      while (isCurrent()) {
        const cached = this.imageSizeCache.get(resolved);
        if (cached) return cached;
        if (this.imageSizeLoads.size < 4) break;
        await Promise.race(this.imageSizeLoads.keys());
      }
      if (!isCurrent()) return undefined;
      let cancel = () => {};
      const pending = new Promise<ImageSize | undefined>(resolve => {
        const image = new Image();
        let finished = false;
        const finish = (size?: ImageSize) => {
          if (finished) return;
          finished = true;
          clearTimeout(timeout);
          image.onload = null;
          image.onerror = null;
          resolve(isValidImageSize(size) ? size : undefined);
        };
        cancel = () => { finish(); image.src = ''; };
        const timeout = setTimeout(() => cancel(), 5000);
        image.onload = () => finish({ width: image.naturalWidth, height: image.naturalHeight });
        image.onerror = () => finish();
        const api = typeof window !== 'undefined' ? window.aeonStageryAPI : undefined;
        image.src = api?.fs && !remote ? encodeURI(`asset://localhost/${resolved}`) : resolved;
      });
      this.imageSizeLoads.set(pending, cancel);
      this.imageSizeCache.set(resolved, pending);
      let size: ImageSize | undefined;
      try {
        size = await pending;
        return size;
      } finally {
        this.imageSizeLoads.delete(pending);
        if (!size && this.imageSizeCache.get(resolved) === pending) this.imageSizeCache.delete(resolved);
      }
    } catch {
      return undefined;
    }
  }

  private resolveValidationPath(targetPath: string): string {
    if (!targetPath) return '';
    let fullPath = targetPath;
    
    // Check if it's already an absolute path or has asset/file protocol
    const isAbsolute = fullPath.startsWith('asset://') || 
                       fullPath.startsWith('file://') || 
                       /^[a-zA-Z]:[/\\]/.test(fullPath) || 
                       fullPath.startsWith('/');

    if (!isAbsolute) {
      const basePath = this.getBasePath();
      fullPath = basePath ? `${basePath}/${targetPath}`.replace(/\\/g, '/') : targetPath;
    }

    // Strip protocols for filesystem checking
    if (fullPath.startsWith('file:///')) {
      fullPath = fullPath.substring(8);
    } else if (fullPath.startsWith('file://')) {
      fullPath = fullPath.substring(7);
    } else if (fullPath.startsWith('asset://localhost/')) {
      fullPath = fullPath.substring(18);
    } else if (fullPath.startsWith('asset://')) {
      fullPath = fullPath.substring(8);
    }

    return fullPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  }

  /**
   * Existence probe with structured mount diagnostics: mount references go
   * through resolveStatus, plain paths keep the historical fs/HEAD check.
   * A filesystem failure marks the probe `unreadable` instead of throwing, so
   * one unreadable mount never costs the whole async validation pass.
   */
  private async probeAsset(filePath: string): Promise<{
    exists: boolean;
    resolution: ResourceResolution | null;
    unreadable?: boolean;
  }> {
    const cached = this.assetCache.get(filePath);
    if (cached && Date.now() - cached.checkedAt < 5000) {
      return cached;
    }

    let exists = false;
    let unreadable = false;
    let resolution: ResourceResolution | null = null;
    if (filePath.trim().startsWith('@mount/') && this.projectResources.getCurrentProject()) {
      try {
        resolution = await this.projectResources.resolveStatus(filePath);
        exists = resolution.status === 'ready';
      } catch (error) {
        console.error(`[ValidationDaemon] Failed to probe mounted asset "${filePath}":`, error);
        unreadable = true;
      }
    } else {
      exists = await this.checkFileOnDisk(filePath);
    }

    const entry = { exists, resolution, ...(unreadable ? { unreadable } : {}), checkedAt: Date.now() };
    this.assetCache.set(filePath, entry);
    return entry;
  }

  private async checkFileOnDisk(targetPath: string): Promise<boolean> {
    const api = typeof window !== 'undefined' ? window.aeonStageryAPI : undefined;
    let fullPath: string;
    try {
      fullPath = await this.resolveProjectAwarePath(targetPath);
    } catch (error) {
      if (error instanceof ProjectResourceResolutionError) return false;
      throw error;
    }
    try {
      if (api?.fs?.exists) {
        return await api.fs.exists(fullPath);
      }
      const res = await fetch('/' + fullPath, { method: 'HEAD' });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async resolveProjectAwarePath(targetPath: string): Promise<string> {
    if (!targetPath) return '';
    if (!this.projectResources.getCurrentProject()) {
      return this.resolveValidationPath(targetPath);
    }
    if (/^(https?:|asset:|file:)/i.test(targetPath) || /^[a-zA-Z]:[/\\]/.test(targetPath) || targetPath.startsWith('/')) {
      return this.resolveValidationPath(targetPath);
    }
    const resolved = await this.projectResources.resolveForRead(targetPath);
    return resolved.replace(/\\/g, '/');
  }

}

function isAggregateMountStatus(resolution: ResourceResolution | null): boolean {
  return resolution?.status === 'mount-unbound' || resolution?.status === 'mount-root-missing';
}

function appendPerformanceSelectionIssue(
  issues: ValidationIssue[],
  event: PerformanceSceneEvent,
  selection: { readonly kind: 'motion' | 'expression'; readonly key: string },
  snapshot: PerformanceCatalogSnapshot,
  failure: Extract<PerformanceSelectionResult, { ok: false }>,
): void {
  const label = selection.kind === 'motion' ? '动作' : '表情';
  const available = snapshot.entries.filter(entry => entry.status === 'selectable' && entry.identity.kind === selection.kind).map(entry => entry.identity.key);
  const caseMatch = available.find(key => key.toLowerCase() === selection.key.toLowerCase());
  const position = snapshot.position;
  let message: string;
  switch (failure.reason) {
    case 'resource-not-found':
      message = caseMatch
        ? `Live2D 模型中的${label} "${caseMatch}" 存在，但${label}名 "${selection.key}" 大小写不匹配`
        : `Live2D 模型的可用${label}列表中未找到${label}名 "${selection.key}"`;
      break;
    case 'unsupported': message = `当前场景不支持应用 Live2D ${label} "${selection.key}"`; break;
    case 'unconfigured': message = `Live2D ${label} "${selection.key}" 的目标角色未配置模型`; break;
    case 'target-mismatch': message = `Live2D ${label} "${selection.key}" 的目标位置无法解析${position.ok ? '' : `: ${position.reason}`}`; break;
    case 'failed': message = `Live2D 模型资源读取失败: "${position.ok ? position.value.model ?? '' : ''}"`; break;
  }
  const parentId = event.locator.statementId;
  issues.push({
    severity: 'error', code: `performance.${failure.reason}`, message,
    actionId: parentId, actionType: event.source.type,
    location: `scene.statements["${parentId}"]${event.locator.kind === 'companion' ? `.companions["${event.locator.companionId}"]` : ''}.params.${selection.kind}`,
  });
}
