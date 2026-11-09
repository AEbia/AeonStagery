import { resolveLocalModelReadPath } from '../../../services/io/localModelReadPath';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SemanticAuthoringLocator } from '../../../api/types/authoring';
import { Live2DPerformanceCatalog, type PerformanceCatalogQuery, type PerformanceCatalogSnapshot, type PerformanceSelectionResult } from '../../../services/live2d/Live2DPerformanceCatalog';
import type { PerformanceSceneContext } from '../../../services/live2d/PerformanceSceneContext';
import { createPerformanceProfileProviderFromTemplatePackages } from '../../../services/template-package/TemplatePerformanceProfileProvider';
import { useOptionalApp } from '../../context/AppContext';

export interface InspectorPerformanceCatalog {
  readonly snapshot: PerformanceCatalogSnapshot | null;
  readonly loading: boolean;
  readonly refresh: () => void;
  readonly select: (kind: 'motion' | 'expression', key: string) => Promise<PerformanceSelectionResult>;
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
  const packageRevision = useSyncExternalStore(listener => packages?.subscribe(listener) ?? (() => {}), () => packages?.getRevision() ?? 0);
  const catalog = useMemo(() => {
    if (!fileAccess) return null;
    return new Live2DPerformanceCatalog(fileAccess, reference => resolveLocalModelReadPath(reference, fileAccess, resources),
      resourceAuthoring ? include => resourceAuthoring.discoverPerformanceFiles(include) : undefined, packages);
  }, [fileAccess, resources, resourceAuthoring, packages]);
  const locatorKey = JSON.stringify(locator);
  // Timeline adapters can recreate wrappers on a render. Their canonical
  // binding revision, rather than wrapper identity, controls resource reloads.
  const positionInput = useRef({ context, locator });
  positionInput.current = { context, locator };
  const bindingRevision = context?.bindingRevision;
  const query = useMemo<PerformanceCatalogQuery | null>(() => {
    if (!bindingRevision || !locatorKey) return null;
    const { context, locator } = positionInput.current;
    return context && locator ? {
      context, locator, includeExternalFiles: true,
      profileProvider: createPerformanceProfileProviderFromTemplatePackages(
        templates?.getPackages() ?? [], project?.metadata.templates?.enabledTemplateIds,
      ),
      sourceRevision: JSON.stringify([project, rootRevision, templateRevision, packageRevision]),
    } : null;
  }, [bindingRevision, locatorKey, templates, project, rootRevision, templateRevision, packageRevision]);
  const [attempt, setAttempt] = useState(0);
  const latestAttempt = useRef(0);
  const [loaded, setLoaded] = useState<{ query: PerformanceCatalogQuery; attempt: number; snapshot: PerformanceCatalogSnapshot } | null>(null);
  const currentQuery = useRef(query);
  currentQuery.current = query;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const refresh = useCallback(() => {
    latestAttempt.current++;
    setAttempt(latestAttempt.current);
  }, []);
  useEffect(() => {
    let cancelled = false;
    if (catalog && query) void catalog.query(query).then(snapshot => {
      if (!cancelled) setLoaded({ query, attempt, snapshot });
    }).catch((error: unknown) => {
      if (!cancelled) setLoaded({ query, attempt, snapshot: {
        status: 'failed', position: query.context.resolve(query.locator), revision: '', entries: [], reads: [], externalFiles: [], externalDiagnostics: [],
        diagnostics: [{ code: 'profile-model-failed', message: error instanceof Error ? error.message : String(error) }],
      } });
    });
    return () => { cancelled = true; };
  }, [catalog, query, attempt]);
  const snapshot = loaded?.query === query && loaded.attempt === attempt ? loaded.snapshot : null;
  const select = useCallback(async (kind: 'motion' | 'expression', key: string): Promise<PerformanceSelectionResult> => {
    if (!catalog || !query) return { ok: false, reason: 'failed', revision: '' };
    const fresh = await catalog.query(query);
    if (!mounted.current || currentQuery.current !== query) return { ok: false, reason: 'target-mismatch', revision: fresh.revision };
    // The selection can still commit, but a later refresh owns the displayed snapshot.
    if (latestAttempt.current === attempt) setLoaded({ query, attempt, snapshot: fresh });
    return catalog.resolveAuthoredSelection(fresh, { kind: 'saved', resourceKind: kind, key });
  }, [catalog, query, attempt]);
  const resolved = query?.context.resolve(query.locator);
  return {
    targetModelPath: resolved?.ok ? resolved.value.model : undefined,
    performanceCatalog: { snapshot, loading: Boolean(catalog && query && !snapshot), refresh, select } satisfies InspectorPerformanceCatalog,
  };
}
