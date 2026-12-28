import { resolveLocalModelReadPath } from '../../../services/io/localModelReadPath';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SemanticAuthoringLocator } from '../../../api/types/authoring';
import { Live2DPerformanceCatalog, type PerformanceCatalogQuery, type PerformanceCatalogSnapshot, type PerformanceSelectionResult } from '../../../services/live2d/Live2DPerformanceCatalog';
import type { PerformanceSceneContext } from '../../../services/live2d/PerformanceSceneContext';
import type { IFileAccess } from '../../../services/io/IFileAccess';
import type { PerformancePackageService } from '../../../services/live2d/PerformancePackageService';
import { createPerformanceProfileProviderFromTemplatePackages } from '../../../services/template-package/TemplatePerformanceProfileProvider';
import { useOptionalApp } from '../../context/AppContext';

export interface InspectorPerformanceCatalog {
  readonly snapshot: PerformanceCatalogSnapshot | null;
  readonly loading: boolean;
  readonly refresh: () => void;
  readonly select: (kind: 'motion' | 'expression', key: string) => Promise<PerformanceSelectionResult>;
  /** Map from package id (namespace) to human-readable package display name. */
  readonly packageNames?: ReadonlyMap<string, string>;
}

interface FileFingerprint {
  readonly path: string;
  readonly mtimeMs?: number;
  readonly sizeBytes?: number;
}

interface SharedCatalogCacheEntry {
  promise: Promise<PerformanceCatalogSnapshot>;
  snapshot?: PerformanceCatalogSnapshot;
  fingerprints?: readonly FileFingerprint[];
  refCount: number;
}

type FileAccessLike = Pick<IFileAccess, 'readFile' | 'stat'>;

// Scoped by fileAccess instance so independent tests and workspaces never leak cached snapshots.
let catalogCacheByFiles = new WeakMap<FileAccessLike, Map<string, SharedCatalogCacheEntry>>();
let packageNameCacheByService = new WeakMap<PerformancePackageService, Map<string, Promise<ReadonlyMap<string, string>>>>();

/** Reset shared model-level catalog caches (primarily for unit tests). */
export function clearPerformanceCatalogCache(): void {
  catalogCacheByFiles = new WeakMap();
  packageNameCacheByService = new WeakMap();
}

function getFileCache(fileAccess: FileAccessLike): Map<string, SharedCatalogCacheEntry> {
  let cache = catalogCacheByFiles.get(fileAccess);
  if (!cache) {
    cache = new Map();
    catalogCacheByFiles.set(fileAccess, cache);
  }
  return cache;
}

function getPackageNameCache(packages: PerformancePackageService): Map<string, Promise<ReadonlyMap<string, string>>> {
  let cache = packageNameCacheByService.get(packages);
  if (!cache) {
    cache = new Map();
    packageNameCacheByService.set(packages, cache);
  }
  return cache;
}

async function captureModelFingerprints(
  fileAccess: FileAccessLike,
  snapshot: PerformanceCatalogSnapshot,
): Promise<readonly FileFingerprint[] | undefined> {
  if (!fileAccess.stat || snapshot.status !== 'ready') return undefined;
  const paths = [...new Set(
    snapshot.reads.flatMap(read => read.models.map(item => item.resolvedPath).filter(Boolean)),
  )];
  if (!paths.length) return undefined;
  try {
    return await Promise.all(paths.map(async path => {
      const info = await fileAccess.stat!(path);
      return { path, mtimeMs: info?.mtimeMs, sizeBytes: info?.sizeBytes };
    }));
  } catch {
    return undefined;
  }
}

async function fingerprintsStillMatch(
  fileAccess: FileAccessLike,
  fingerprints: readonly FileFingerprint[] | undefined,
): Promise<boolean> {
  if (!fileAccess.stat || !fingerprints?.length) return false;
  try {
    for (const expected of fingerprints) {
      const current = await fileAccess.stat(expected.path);
      if (!current || current.mtimeMs !== expected.mtimeMs || current.sizeBytes !== expected.sizeBytes) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function useModelData(args: {
  context: PerformanceSceneContext | null;
  locator: SemanticAuthoringLocator | undefined;
}) {
  return useCharacterModelData(args.context, args.locator);
}

export function useCharacterModelData(context: PerformanceSceneContext | null, locator: SemanticAuthoringLocator | undefined) {
  const services = useOptionalApp()?.services;
  const workspace = services?.projectWorkspace;
  const templates = services?.templatePackages;
  const roots = services?.libraryRoots;
  const project = useSyncExternalStore(
    listener => workspace?.subscribe(listener) ?? (() => {}),
    () => workspace?.getCurrentProject() ?? null,
  );
  const templateRevision = useSyncExternalStore(
    listener => templates?.subscribe(listener) ?? (() => {}),
    () => templates?.getRevision() ?? 0,
  );
  const rootRevision = useSyncExternalStore(
    listener => roots?.subscribe(listener) ?? (() => {}),
    () => JSON.stringify(roots?.getRoots() ?? []),
  );
  const fileAccess = services?.fileAccess;
  const resources = services?.projectResources;
  const packages = services?.performancePackages;
  const resourceAuthoring = services?.resourceAuthoring;
  const packageRevision = useSyncExternalStore(
    listener => packages?.subscribe(listener) ?? (() => {}),
    () => packages?.getRevision() ?? 0,
  );

  const catalog = useMemo(() => {
    if (!fileAccess) return null;
    return new Live2DPerformanceCatalog(
      fileAccess,
      reference => resolveLocalModelReadPath(reference, fileAccess, resources),
      resourceAuthoring ? include => resourceAuthoring.discoverPerformanceFiles(include) : undefined,
      packages,
    );
  }, [fileAccess, resources, resourceAuthoring, packages]);

  const locatorKey = JSON.stringify(locator);
  // Timeline adapters can recreate wrappers on a render. Their canonical
  // binding revision, rather than wrapper identity, controls resource reloads.
  const positionInput = useRef({ context, locator });
  positionInput.current = { context, locator };
  const bindingRevision = context?.bindingRevision;

  const resolved = useMemo(
    () => (bindingRevision && locatorKey ? positionInput.current.context?.resolve(positionInput.current.locator!) : undefined),
    [bindingRevision, locatorKey],
  );
  const resolvedCharacterId = resolved?.ok ? resolved.value.characterId : undefined;
  const resolvedModel = resolved?.ok ? resolved.value.model : undefined;
  const charactersRevision = useMemo(
    () => JSON.stringify(bindingRevision ? positionInput.current.context?.document.meta.characters ?? [] : []),
    [bindingRevision],
  );
  const projectRoot = (project as { rootPath?: string } | null)?.rootPath ?? '';
  const sourceRevision = useMemo(
    () => JSON.stringify([project, rootRevision, templateRevision, packageRevision]),
    [project, rootRevision, templateRevision, packageRevision],
  );

  const sharedCacheKey = useMemo(() => {
    if (!resolved?.ok || !resolvedModel) return null;
    return JSON.stringify([
      projectRoot,
      resolvedCharacterId ?? '',
      resolvedModel,
      charactersRevision,
      sourceRevision,
    ]);
  }, [projectRoot, resolved?.ok, resolvedCharacterId, resolvedModel, charactersRevision, sourceRevision]);

  const query = useMemo<PerformanceCatalogQuery | null>(() => {
    if (!bindingRevision || !locatorKey) return null;
    const { context: activeContext, locator: activeLocator } = positionInput.current;
    return activeContext && activeLocator ? {
      context: activeContext,
      locator: activeLocator,
      profileProvider: createPerformanceProfileProviderFromTemplatePackages(
        templates?.getPackages() ?? [],
        project?.metadata.templates?.enabledTemplateIds,
      ),
      sourceRevision,
    } : null;
  }, [bindingRevision, locatorKey, templates, project, sourceRevision]);

  const [attempt, setAttempt] = useState(0);
  const latestAttempt = useRef(0);
  const forceRefreshAttempt = useRef(0);
  const [loaded, setLoaded] = useState<{ query: PerformanceCatalogQuery; attempt: number; snapshot: PerformanceCatalogSnapshot } | null>(null);
  const currentQuery = useRef(query);
  currentQuery.current = query;
  const currentCacheKey = useRef(sharedCacheKey);
  currentCacheKey.current = sharedCacheKey;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Resolve human-readable package names once per package/template revision.
  const templatePackageNames = useMemo(() => {
    void templateRevision;
    const map = new Map<string, string>();
    for (const pkg of templates?.getPackages() ?? []) {
      const id = pkg.manifest.template.id;
      const name = pkg.manifest.template.name;
      if (id && name) map.set(id, name);
    }
    return map;
  }, [templates, templateRevision]);
  const [sessionPackageNames, setSessionPackageNames] = useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    if (!packages?.createReadSession) {
      setSessionPackageNames(null);
      return;
    }
    let cancelled = false;
    const cache = getPackageNameCache(packages);
    const key = `${projectRoot}:${packageRevision}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = packages.createReadSession().then(session => {
        const names = new Map<string, string>();
        for (const manifest of session.manifests) {
          if (manifest.template.id && manifest.template.name) {
            names.set(manifest.template.id, manifest.template.name);
          }
        }
        return names as ReadonlyMap<string, string>;
      }).catch(() => new Map<string, string>());
      cache.set(key, pending);
    }
    void pending.then(names => {
      if (!cancelled) setSessionPackageNames(names);
    });
    return () => { cancelled = true; };
  }, [packages, projectRoot, packageRevision]);

  const packageNames = useMemo<ReadonlyMap<string, string> | undefined>(() => {
    if (!templatePackageNames.size && !sessionPackageNames?.size) return undefined;
    const merged = new Map<string, string>(templatePackageNames);
    if (sessionPackageNames) {
      for (const [id, name] of sessionPackageNames) merged.set(id, name);
    }
    return merged;
  }, [templatePackageNames, sessionPackageNames]);

  const refresh = useCallback(() => {
    latestAttempt.current++;
    forceRefreshAttempt.current = latestAttempt.current;
    if (fileAccess && currentCacheKey.current) {
      getFileCache(fileAccess).delete(currentCacheKey.current);
    }
    setAttempt(latestAttempt.current);
  }, [fileAccess]);

  useEffect(() => {
    let cancelled = false;
    if (!catalog || !query || !fileAccess) return undefined;

    const forceFresh = attempt > 0 && forceRefreshAttempt.current === attempt;
    const cache = sharedCacheKey ? getFileCache(fileAccess) : null;
    const existing = !forceFresh && sharedCacheKey ? cache?.get(sharedCacheKey) : undefined;

    let activeEntry: SharedCatalogCacheEntry | undefined;
    let promise: Promise<PerformanceCatalogSnapshot>;
    if (existing && existing.snapshot?.status !== 'failed') {
      existing.refCount += 1;
      activeEntry = existing;
      promise = existing.promise;
    } else {
      const nextPromise = catalog.query(query);
      if (cache && sharedCacheKey) {
        const entry: SharedCatalogCacheEntry = { promise: nextPromise, refCount: 1 };
        activeEntry = entry;
        cache.set(sharedCacheKey, entry);
        void nextPromise.then(async snapshot => {
          if (cache.get(sharedCacheKey) !== entry) return;
          if (snapshot.status === 'failed') {
            cache.delete(sharedCacheKey);
            return;
          }
          entry.snapshot = snapshot;
          entry.fingerprints = await captureModelFingerprints(fileAccess, snapshot);
        }).catch(() => {
          if (cache.get(sharedCacheKey) === entry) cache.delete(sharedCacheKey);
        });
      }
      promise = nextPromise;
    }

    void promise.then(snapshot => {
      if (!cancelled) setLoaded({ query, attempt, snapshot });
    }).catch((error: unknown) => {
      if (!cancelled) setLoaded({
        query,
        attempt,
        snapshot: {
          status: 'failed',
          position: query.context.resolve(query.locator),
          revision: '',
          entries: [],
          reads: [],
          externalFiles: [],
          externalDiagnostics: [],
          diagnostics: [{ code: 'profile-model-failed', message: error instanceof Error ? error.message : String(error) }],
        },
      });
    });
    return () => {
      cancelled = true;
      if (cache && sharedCacheKey && activeEntry) {
        activeEntry.refCount -= 1;
        if (activeEntry.refCount <= 0 && cache.get(sharedCacheKey) === activeEntry) {
          cache.delete(sharedCacheKey);
        }
      }
    };
  }, [catalog, query, attempt, fileAccess, sharedCacheKey]);

  const snapshot = loaded?.query === query && loaded.attempt === attempt ? loaded.snapshot : null;

  const select = useCallback(async (kind: 'motion' | 'expression', key: string): Promise<PerformanceSelectionResult> => {
    if (!catalog || !query || !fileAccess) return { ok: false, reason: 'failed', revision: '' };

    // When file stat metadata is available and all backing model files are unchanged,
    // reuse the ready cached snapshot to avoid redundant full disk reads on click.
    const cacheKey = currentCacheKey.current;
    const cached = cacheKey ? getFileCache(fileAccess).get(cacheKey) : undefined;
    if (cached?.snapshot?.status === 'ready' && await fingerprintsStillMatch(fileAccess, cached.fingerprints)) {
      if (!mounted.current || currentQuery.current !== query) {
        return { ok: false, reason: 'target-mismatch', revision: cached.snapshot.revision };
      }
      return catalog.resolveAuthoredSelection(cached.snapshot, { kind: 'saved', resourceKind: kind, key });
    }

    const fresh = await catalog.query(query);
    if (!mounted.current || currentQuery.current !== query) {
      return { ok: false, reason: 'target-mismatch', revision: fresh.revision };
    }
    const existingEntry = cacheKey ? getFileCache(fileAccess).get(cacheKey) : undefined;
    if (existingEntry && fresh.status !== 'failed') {
      const fingerprints = await captureModelFingerprints(fileAccess, fresh);
      existingEntry.promise = Promise.resolve(fresh);
      existingEntry.snapshot = fresh;
      existingEntry.fingerprints = fingerprints;
    }
    // The selection can still commit, but a later refresh owns the displayed snapshot.
    if (latestAttempt.current === attempt) setLoaded({ query, attempt, snapshot: fresh });
    return catalog.resolveAuthoredSelection(fresh, { kind: 'saved', resourceKind: kind, key });
  }, [catalog, query, attempt, fileAccess]);

  return {
    targetModelPath: resolvedModel,
    performanceCatalog: {
      snapshot,
      loading: Boolean(catalog && query && !snapshot),
      refresh,
      select,
      packageNames,
    } satisfies InspectorPerformanceCatalog,
  };
}
