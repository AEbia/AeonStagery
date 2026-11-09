import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useOptionalApp } from '../../context/AppContext';
import { Live2DPerformanceCatalog, type PerformanceCatalogSnapshot } from '../../../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../../../services/live2d/PerformanceSceneContext';
import type { PerformancePackageReadSession } from '../../../services/live2d/PerformancePackageService';
import { createPerformanceProfileProviderFromTemplatePackages } from '../../../services/template-package/TemplatePerformanceProfileProvider';
import type { PreparedPerformance } from '../../../engine/runtime/Live2DRuntimeContracts';
import { resolveLocalModelReadPath } from '../../../services/io/localModelReadPath';
import { leafName, performanceItems } from '../performanceBrowserModel';
import { performanceAnnotationIdentity } from '../../../services/live2d/PerformanceAnnotations';

export interface PerformanceModelOption { value: string; label: string }

export function usePerformanceResourceData() {
  const app = useOptionalApp();
  const services = app?.services;
  const { performancePackages: packages, templatePackages: templates, projectWorkspace: workspace } = services ?? {};
  const documentStore = app?.stores.document;
  const project = useSyncExternalStore(listener => workspace?.subscribe(listener) ?? (() => {}), () => workspace?.getCurrentProject() ?? null);
  const document = useSyncExternalStore(listener => documentStore?.subscribe(listener) ?? (() => {}), () => documentStore?.getCurrentSceneDocumentView() ?? null);
  const packageRevision = useSyncExternalStore(listener => packages?.subscribe(listener) ?? (() => {}), () => packages?.getRevision() ?? 0);
  const templateRevision = useSyncExternalStore(listener => templates?.subscribe(listener) ?? (() => {}), () => templates?.getRevision() ?? 0);
  const [session, setSession] = useState<PerformancePackageReadSession | null>(null);
  const [snapshot, setSnapshot] = useState<PerformanceCatalogSnapshot | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [extraModels, setExtraModels] = useState<string[]>([]);
  const [projectModels, setProjectModels] = useState<PerformanceModelOption[]>([]);
  const [modelDiscoveryError, setModelDiscoveryError] = useState('');
  const [modelChoice, setModelChoice] = useState('');
  const [reports, setReports] = useState<readonly PreparedPerformance[]>([]);
  useEffect(() => {
    let cancelled = false;
    setModelDiscoveryError('');
    const discover = async () => {
      if (!project || !services?.resourceAuthoring) { if (!cancelled) setProjectModels([]); return; }
      const candidates = await services.resourceAuthoring.discoverProjectModels();
      if (!cancelled) {
        const next = candidates.map(item => ({ value: item.model, label: item.name }));
        setProjectModels(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
      }
    };
    void discover().catch(() => { if (!cancelled) setModelDiscoveryError('项目模型列表读取失败，请刷新资源。'); });
    return () => { cancelled = true; };
  }, [project, services, templateRevision, revision]);
  const sceneModels = useMemo(() => {
    const models = new Map<string, string>();
    for (const character of document?.meta.characters ?? []) {
      if (character.model) models.set(character.model, character.name || character.id);
      for (const variant of character.variants ?? []) if (variant.model) models.set(variant.model, `${character.name || character.id} · ${leafName(variant.model)}`);
    }
    if (document) {
      const context = new PerformanceSceneContext(document);
      for (const event of context.events) {
        const target = context.resolve(event.locator);
        if (target.ok && target.value.model && !models.has(target.value.model)) models.set(target.value.model, target.value.characterId);
      }
    }
    for (const item of projectModels) if (!models.has(item.value)) models.set(item.value, item.label);
    for (const path of extraModels) if (!models.has(path)) models.set(path, leafName(path));
    return [...models].map(([value, label]) => ({ value, label }));
  }, [document, extraModels, projectModels]);
  const modelOptions = useMemo(() => {
    const models = new Map(sceneModels.map(item => [item.value, item.label]));
    for (const read of snapshot?.reads ?? []) if (read.model && !models.has(read.model)) models.set(read.model, leafName(read.model));
    return [...models].map(([value, label]) => ({ value, label }));
  }, [sceneModels, snapshot]);
  const model = modelOptions.some(item => item.value === modelChoice) ? modelChoice : modelOptions[0]?.value ?? '';
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const provider = useMemo(() => {
    void templateRevision;
    return createPerformanceProfileProviderFromTemplatePackages(templates?.getPackages() ?? [], project?.metadata.templates?.enabledTemplateIds);
  }, [templates, project, templateRevision]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError('');
    const read = async () => {
      if (!packages || !services?.fileAccess || !services.projectResources) return;
      const next = await packages.createReadSession();
      if (!cancelled) setSession(next);
      const source = document ?? { schemaVersion: 5 as const, sceneId: 'resource-browser', meta: { title: '', characters: [] }, statements: [] };
      const catalog = await new Live2DPerformanceCatalog(services.fileAccess,
        reference => resolveLocalModelReadPath(reference, services.fileAccess, services.projectResources),
        services.resourceAuthoring ? include => services.resourceAuthoring!.discoverPerformanceFiles(include) : undefined, packages).query({
        context: new PerformanceSceneContext(source), purpose: 'browse', models: sceneModels.map(item => item.value),
        locator: { kind: 'insert-statement', statementIndex: source.statements.length, time: 0, target: source.meta.characters?.[0]?.id ?? '' }, profileProvider: provider,
      });
      if (!cancelled) setSnapshot(catalog);
    };
    void read().catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [packages, services, document, sceneModels, project, packageRevision, provider, revision]);
  useEffect(() => {
    const update = () => {
      const next = services?.getPerformanceReports?.() ?? [];
      setReports(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    update(); const timer = setInterval(update, 2000); return () => clearInterval(timer);
  }, [services]);
  const items = useMemo(() => {
    if (!snapshot) return [];
    const sources = provider?.listAnnotations?.() ?? [];
    const inherited = new Map<string, { text: string; source: string }>();
    const conflicts = new Set<string>();
    for (const source of sources) {
      if (source.scope === 'project') continue;
      for (const annotation of source.document.annotations) {
        const key = performanceAnnotationIdentity(annotation.kind, annotation.resource);
        if (inherited.has(key) && inherited.get(key)?.text !== annotation.description) conflicts.add(key);
        else inherited.set(key, { text: annotation.description, source: templates?.getPackages().find(item => item.manifest.template.id === source.templateId)?.manifest.template.name ?? source.document.name });
      }
    }
    const nativeAnnotations = new Map(snapshot.entries.filter(entry => entry.identity.model === model).map(entry => [`${entry.identity.kind}:${entry.identity.key}`, entry.annotations]));
    const packageOwners = new Map<string, string>();
    for (const entry of snapshot.packageEntries ?? []) if (entry.model === model && entry.namespace && !packageOwners.has(`${entry.kind}:${entry.sourceKey}`)) packageOwners.set(`${entry.kind}:${entry.sourceKey}`, entry.namespace);
    return performanceItems(snapshot, model, undefined, true).map(item => {
      if (item.namespace) {
        // The first package also wins explicitly borrowed owner:name calls.
        const id = `${item.kind}:${item.sourceKey}`;
        const first = packageOwners.get(id) === item.namespace;
        const split = item.sourceKey?.lastIndexOf('/') ?? -1;
        return first && !nativeAnnotations.has(id) && item.key.includes('@') && split >= 0 ? { ...item, key: `${item.sourceKey!.slice(0, split)}:${item.name}` } : item;
      }
      const resource = item.external ? { kind: 'externalFile' as const, file: item.external.identity.reference }
        : { kind: 'modelEntry' as const, model, key: item.sourceKey ?? item.key };
      const identity = performanceAnnotationIdentity(item.kind, resource);
      const annotations = item.external?.annotations ?? nativeAnnotations.get(`${item.kind}:${resourceKey(resource)}`) ?? [];
      const legacy = annotations.find(annotation => annotation.scope !== 'project' && annotation.description);
      const fallback = conflicts.has(identity) ? undefined : inherited.get(identity) ?? (legacy?.description ? { text: legacy.description, source: legacy.templateId ?? legacy.profileId } : undefined);
      return { ...item, inheritedDescription: fallback, descriptionScope: annotations.some(annotation => annotation.scope === 'project') ? 'project' as const : fallback ? 'template' as const : undefined };
    });
  }, [snapshot, model, provider, templates]);
  const pickModel = useCallback(async () => {
    const result = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择 Live2D 模型', properties: ['openFile'], filters: [{ name: 'Live2D 模型', extensions: ['json', 'wmdl'] }] });
    const path = result?.filePaths?.[0];
    if (result?.canceled || !path) return;
    // A file inside the project keeps the same annotation identity as scene models.
    let reference = path;
    if (project && services?.projectResources) {
      try { reference = (await services.projectResources.normalizeForStorage(path, 'figure')).relativePath; }
      catch { /* An unregistered local file remains available for browsing and extraction. */ }
    }
    setExtraModels(previous => [...new Set([...previous, reference])]); setModelChoice(reference);
  }, [project, services]);
  return { services, packages, templates, project, session, snapshot, modelOptions, model, setModel: setModelChoice, items,
    loading, error: error || modelDiscoveryError, reports, refresh, pickModel };
}
function resourceKey(resource: { kind: 'modelEntry'; key: string } | { kind: 'externalFile'; file: string }) {
  return resource.kind === 'modelEntry' ? resource.key : resource.file;
}
export type PerformanceResourceData = ReturnType<typeof usePerformanceResourceData>;
