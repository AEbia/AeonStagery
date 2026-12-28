import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useOptionalApp } from '../../context/AppContext';
import { performancePackageDraft, type PerformancePackageDraft } from '../../../services/live2d/PerformancePackageAuthoring';
import type { ActivePerformancePackage, PerformancePackageReadSession } from '../../../services/live2d/PerformancePackageService';
import { Live2DPerformanceSourceReader } from '../../../services/live2d/Live2DPerformanceSourceReader';
import type { Live2DPerformanceReadResult } from '../../../services/live2d/Live2DPerformanceSources';
import { resolveLocalModelReadPath } from '../../../services/io/localModelReadPath';
import { findProjectPerformanceUsages } from '../../../services/live2d/PerformanceUsage';
import { freshPackageDraft, samePackageDraft, travelPackageDraft, updatePackageDraft, type PackageDraftHistory } from './performancePackageHistory';
import { extractSceneModels, getRecentWorkbenchModels, rememberWorkbenchModel } from './workbenchSceneModels';
import { findAffectedEntriesForUsageCheck } from './workbenchPackageOperations';

const newDraft = (): PerformancePackageDraft => ({ id: `actions.${crypto.randomUUID()}`, name: '', roles: [], entries: [] });
const isDirty = (draft: PackageDraftHistory) => draft.dirty;

function sessionPackages(session: PerformancePackageReadSession | null): readonly ActivePerformancePackage[] {
  if (!session) return [];
  if (session.packages) return session.packages;
  return session.manifests.flatMap(manifest => {
    const adopted = session.state.packages.find(item => item.id === manifest.template.id);
    if (!adopted) return [];
    return [{
      id: adopted.id,
      version: adopted.version,
      scope: 'project' as const,
      root: adopted.manifest.slice(0, adopted.manifest.lastIndexOf('/')),
      manifestPath: adopted.manifest,
      revision: adopted.manifest,
      manifest,
      adopted,
    }];
  });
}

/** Package authoring reads active scene characters in-memory without scanning loose files on disk. */
export function usePerformancePackageEditor() {
  const app = useOptionalApp();
  const services = app?.services;
  const documentStore = app?.stores?.document;
  const { performancePackages: packages, templatePackages: templates, projectWorkspace: workspace } = services ?? {};
  const project = useSyncExternalStore(listener => workspace?.subscribe(listener) ?? (() => {}), () => workspace?.getCurrentProject() ?? null);
  const sceneDocument = useSyncExternalStore(
    listener => documentStore?.subscribe(listener) ?? (() => {}),
    () => documentStore?.getCurrentSceneDocumentView() ?? null,
  );
  const sceneModels = useMemo(() => extractSceneModels(sceneDocument), [sceneDocument]);
  const packageRevision = useSyncExternalStore(listener => packages?.subscribe(listener) ?? (() => {}), () => packages?.getRevision() ?? 0);
  const templateRevision = useSyncExternalStore(listener => templates?.subscribe(listener) ?? (() => {}), () => templates?.getRevision() ?? 0);
  const canSave = Boolean(packages && (project || packages.supportsSharedLibrary));
  const [session, setSession] = useState<PerformancePackageReadSession | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, PackageDraftHistory>>(new Map());
  const [choice, setChoice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const operating = useRef(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<ReadonlyMap<string, Live2DPerformanceReadResult>>(new Map());
  const [modelLoading, setModelLoading] = useState(false);
  const modelOperation = useRef(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [recentVersion, setRecentVersion] = useState(0);
  const refresh = useCallback(() => setRefreshKey(value => value + 1), []);
  const recentModels = useMemo(
    () => {
      void recentVersion;
      return getRecentWorkbenchModels(project?.rootPath);
    },
    [project?.rootPath, recentVersion],
  );
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    if (!packages) { setLoading(false); return; }
    void packages.createReadSession().then(next => {
      if (cancelled) return;
      setSession(next);
      const active = sessionPackages(next);
      const activeIds = new Set(active.map(item => item.id));
      setDrafts(previous => {
        const updated = new Map<string, PackageDraftHistory>();
        for (const [key, existing] of previous) {
          if (!existing.value.baseManifest || isDirty(existing) || activeIds.has(key)) updated.set(key, existing);
        }
        for (const item of active) {
          const existing = updated.get(item.id);
          if (!existing || !isDirty(existing)) {
            const value = performancePackageDraft(item.manifest, item.revision);
            // Preserve redo on a clean draft unless the saved generation actually changed.
            if (!existing || !samePackageDraft(existing.baseline, value)) updated.set(value.id, freshPackageDraft(value));
          }
        }
        return updated;
      });
    }, cause => { if (!cancelled) setError(`读取动作包失败：${cause instanceof Error ? cause.message : String(cause)}`); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [packages, project, packageRevision, templateRevision, refreshKey]);
  useEffect(() => {
    if (loading) return;
    if (choice && drafts.has(choice)) return;
    const first = sessionPackages(session)[0]?.id ?? [...drafts.keys()][0];
    if (first) { setChoice(first); return; }
    const value = newDraft();
    setDrafts(previous => new Map(previous).set(value.id, freshPackageDraft(value)));
    setChoice(value.id);
  }, [loading, choice, drafts, session]);
  const current = drafts.get(choice)?.value;
  const dirtyIds = useMemo(() => new Set([...drafts.entries()].filter(([, draft]) => isDirty(draft)).map(([key]) => key)), [drafts]);
  const dirty = dirtyIds.size > 0;
  const allDrafts = useMemo(() => [...drafts.values()].map(draft => draft.value), [drafts]);
  const update = (value: PerformancePackageDraft, editKey?: string) => {
    if (busy || modelLoading) return;
    const time = Date.now();
    setDrafts(previous => {
      const existing = previous.get(value.id);
      const next = existing ? updatePackageDraft(existing, value, editKey, time) : freshPackageDraft(value);
      return next === existing ? previous : new Map(previous).set(value.id, next);
    });
    setError('');
  };
  const travel = (direction: 'past' | 'future') => {
    if (busy || modelLoading) return;
    setDrafts(previous => {
      const draft = previous.get(choice);
      if (!draft) return previous;
      const next = travelPackageDraft(draft, direction);
      return next === draft ? previous : new Map(previous).set(choice, next);
    });
    setError('');
  };
  const create = () => {
    if (current && !current.baseManifest && !current.roles.length && !current.name) return;
    const value = newDraft();
    update(value); setChoice(value.id);
  };
  const choose = useCallback((id: string) => {
    setDrafts(previous => new Map([...previous].filter(([key, editor]) => key === id || editor.value.baseManifest || isDirty(editor) || editor.past.length || editor.future.length)));
    setChoice(id); setError('');
  }, []);
  const forget = (id: string) => {
    const replacement = [...drafts.keys()].find(key => key !== id);
    const empty = !replacement && choice === id ? newDraft() : undefined;
    setDrafts(previous => {
      const next = new Map([...previous].filter(([key]) => key !== id));
      if (empty) next.set(empty.id, freshPackageDraft(empty));
      return next;
    });
    if (choice === id) setChoice(replacement ?? empty!.id);
  };
  const save = async (): Promise<boolean> => {
    if (operating.current || modelOperation.current || !packages || !canSave) return false;
    operating.current = true; setBusy(true); setSaving(true); setError('');
    let savingId = choice;
    try {
      for (const editor of drafts.values()) {
        if (!isDirty(editor)) continue;
        savingId = editor.value.id;
        const previousEntries = session?.manifests.find(item => item.template.id === savingId)?.performanceResources?.entries ?? [];
        const { deleted, ownerChanged } = findAffectedEntriesForUsageCheck(previousEntries, editor.value.entries);
        const affected = [...deleted, ...ownerChanged];
        if (affected.length && project) {
          if (!services?.fileAccess) throw new Error('暂时无法读取项目文件，请重新打开项目。');
          const usages = await findProjectPerformanceUsages(project, app?.stores.document.getCurrentSceneDocumentView() ?? null, services.fileAccess, savingId, affected);
          if (usages.length) {
            const summary = usages.map(item => `${item.scene}（${item.count} 处）`).join('、');
            const reason = deleted.length
              ? `被移除的动作或表情还在场景里用着，请先换掉引用或撤销删除：${summary}`
              : `这个角色的动作还在场景里用着，请先换掉引用或撤销改名：${summary}`;
            throw new Error(reason);
          }
        }
        await packages.savePackage(editor.value);
        const next = await packages.createReadSession();
        const saved = sessionPackages(next).find(item => item.id === editor.value.id);
        if (!saved) throw new Error('动作包已保存但重新读取失败，请刷新重试。');
        const value = performancePackageDraft(saved.manifest, saved.revision);
        setSession(next);
        setDrafts(previous => new Map(previous).set(value.id, freshPackageDraft(value)));
      }
      return true;
    } catch (cause) {
      setChoice(savingId);
      setError(`保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
      return false;
    } finally { operating.current = false; setBusy(false); setSaving(false); }
  };
  const run = async (action: () => Promise<unknown>) => {
    if (operating.current) return;
    operating.current = true; setBusy(true); setError('');
    try { await action(); refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { operating.current = false; setBusy(false); }
  };
  const bindModelOwner = async (model: string, owner: string) => {
    if (!packages || !project) return;
    await run(() => packages.bindModelOwner(model, owner));
  };
  const loadModel = async (path: string, remember = false): Promise<{ model: string; result: Live2DPerformanceReadResult } | undefined> => {
    if (!path.trim()) return undefined;
    const cached = models.get(path);
    if (cached && cached.status === 'ready') return { model: path, result: cached };
    if (modelOperation.current || operating.current) return undefined;
    modelOperation.current = true; setModelLoading(true); setError('');
    try {
      if (!services?.fileAccess) throw new Error('暂时无法读取文件，请重新打开项目。');
      const result = await new Live2DPerformanceSourceReader(services.fileAccess,
        reference => resolveLocalModelReadPath(reference, services.fileAccess, services.projectResources)).read(path);
      if (result.status !== 'ready') throw new Error('无法读取这个模型，请选择 model.json、model3.json 或 .wmdl 文件。');
      setModels(previous => new Map(previous).set(path, result));
      if (remember) {
        rememberWorkbenchModel(project?.rootPath, path);
        setRecentVersion(value => value + 1);
      }
      return { model: path, result };
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return undefined; }
    finally { modelOperation.current = false; setModelLoading(false); }
  };
  const pickModel = async (): Promise<{ model: string; result: Live2DPerformanceReadResult } | undefined> => {
    if (modelOperation.current || operating.current) return;
    modelOperation.current = true; setModelLoading(true); setError('');
    try {
      const selected = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择 Live2D 模型', properties: ['openFile'], filters: [{ name: 'Live2D 模型', extensions: ['json', 'wmdl'] }] });
      const path = selected?.filePaths?.[0];
      if (selected?.canceled || !path) return;
      if (!services?.fileAccess) throw new Error('暂时无法读取文件，请重新打开项目。');
      const result = await new Live2DPerformanceSourceReader(services.fileAccess,
        reference => resolveLocalModelReadPath(reference, services.fileAccess, services.projectResources)).read(path);
      if (result.status !== 'ready') throw new Error('无法读取这个模型，请选择 model.json、model3.json 或 .wmdl 文件。');
      setModels(previous => new Map(previous).set(path, result));
      rememberWorkbenchModel(project?.rootPath, path);
      setRecentVersion(value => value + 1);
      return { model: path, result };
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return undefined; }
    finally { modelOperation.current = false; setModelLoading(false); }
  };
  const packageOptions = useMemo(() => [...drafts.values()].map(editor => ({
    value: editor.value.id, label: `${editor.value.name || '新动作包'}${isDirty(editor) ? ' · 未保存' : ''}`,
  })), [drafts]);
  return { services, packages, templates, project, sceneModels, recentModels, canSave, session, current, allDrafts, dirty, dirtyIds, loading, busy: busy || modelLoading,
    error, saving, models, modelLoading, packageOptions, choice, choose, update, create, save, run, bindModelOwner, loadModel, pickModel,
    refresh, forget, setError,
    canUndo: !!drafts.get(choice)?.past.length, canRedo: !!drafts.get(choice)?.future.length,
    undo: () => travel('past'), redo: () => travel('future') };
}

export type PerformancePackageEditor = ReturnType<typeof usePerformancePackageEditor>;
