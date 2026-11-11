import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useOptionalApp } from '../../context/AppContext';
import { performancePackageDraft, type PerformancePackageDraft } from '../../../services/live2d/PerformancePackageAuthoring';
import type { PerformancePackageReadSession } from '../../../services/live2d/PerformancePackageService';
import { Live2DPerformanceSourceReader } from '../../../services/live2d/Live2DPerformanceSourceReader';
import type { Live2DPerformanceReadResult } from '../../../services/live2d/Live2DPerformanceSources';
import { resolveLocalModelReadPath } from '../../../services/io/localModelReadPath';

interface EditorDraft { readonly value: PerformancePackageDraft; readonly baseline: string }
const newDraft = (): PerformancePackageDraft => ({ id: `actions.${crypto.randomUUID()}`, name: '', roles: [], entries: [] });
const isDirty = (draft: EditorDraft) => JSON.stringify(draft.value) !== draft.baseline;

/** Package authoring deliberately does not discover scene characters or loose performance files. */
export function usePerformancePackageEditor() {
  const services = useOptionalApp()?.services;
  const { performancePackages: packages, templatePackages: templates, projectWorkspace: workspace } = services ?? {};
  const project = useSyncExternalStore(listener => workspace?.subscribe(listener) ?? (() => {}), () => workspace?.getCurrentProject() ?? null);
  const packageRevision = useSyncExternalStore(listener => packages?.subscribe(listener) ?? (() => {}), () => packages?.getRevision() ?? 0);
  const templateRevision = useSyncExternalStore(listener => templates?.subscribe(listener) ?? (() => {}), () => templates?.getRevision() ?? 0);
  const [session, setSession] = useState<PerformancePackageReadSession | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, EditorDraft>>(new Map());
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
  const refresh = useCallback(() => setRefreshKey(value => value + 1), []);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    if (!packages) { setLoading(false); return; }
    void packages.createReadSession().then(next => {
      if (cancelled) return;
      setSession(next);
      setDrafts(previous => {
        const updated = new Map(previous);
        for (const manifest of next.manifests) {
          const reference = next.state.packages.find(item => item.id === manifest.template.id)?.manifest;
          if (!reference) continue;
          const existing = updated.get(manifest.template.id);
          if (!existing || !isDirty(existing)) {
            const value = performancePackageDraft(manifest, reference);
            updated.set(value.id, { value, baseline: JSON.stringify(value) });
          }
        }
        return updated;
      });
    }, cause => { if (!cancelled) setError(`动作包读取失败：${cause instanceof Error ? cause.message : String(cause)}`); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [packages, project, packageRevision, templateRevision, refreshKey]);
  useEffect(() => {
    if (loading || choice) return;
    const first = session?.state.packages[0]?.id;
    if (first) { setChoice(first); return; }
    const value = newDraft();
    setDrafts(previous => new Map(previous).set(value.id, { value, baseline: JSON.stringify(value) }));
    setChoice(value.id);
  }, [loading, choice, session]);
  const current = drafts.get(choice)?.value;
  const dirty = [...drafts.values()].some(isDirty);
  const update = (value: PerformancePackageDraft) => {
    setDrafts(previous => {
      const existing = previous.get(value.id);
      return new Map(previous).set(value.id, { value, baseline: existing?.baseline ?? JSON.stringify(value) });
    });
    setError('');
  };
  const create = () => {
    if (current && !current.baseManifest && !current.roles.length && !current.name) return;
    const value = newDraft();
    update(value); setChoice(value.id);
  };
  const choose = (id: string) => {
    setDrafts(previous => new Map([...previous].filter(([key, editor]) => key === id || editor.value.baseManifest || isDirty(editor))));
    setChoice(id); setError('');
  };
  const forget = (id: string) => {
    const replacement = [...drafts.keys()].find(key => key !== id);
    const empty = !replacement && choice === id ? newDraft() : undefined;
    setDrafts(previous => {
      const next = new Map([...previous].filter(([key]) => key !== id));
      if (empty) next.set(empty.id, { value: empty, baseline: JSON.stringify(empty) });
      return next;
    });
    if (choice === id) setChoice(replacement ?? empty!.id);
  };
  const save = async (): Promise<boolean> => {
    if (operating.current || modelOperation.current || !packages || !project) return false;
    operating.current = true; setBusy(true); setSaving(true); setError('');
    let savingId = choice;
    try {
      for (const editor of drafts.values()) {
        if (!isDirty(editor)) continue;
        savingId = editor.value.id;
        await packages.savePackage(editor.value);
        const next = await packages.createReadSession();
        const manifest = next.manifests.find(item => item.template.id === editor.value.id);
        const adopted = next.state.packages.find(item => item.id === editor.value.id);
        if (!manifest || !adopted) throw new Error('保存后的动作包无法读取，请刷新重试。');
        const value = performancePackageDraft(manifest, adopted.manifest);
        setSession(next);
        setDrafts(previous => new Map(previous).set(value.id, { value, baseline: JSON.stringify(value) }));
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
  const pickModel = async (): Promise<{ model: string; result: Live2DPerformanceReadResult } | undefined> => {
    if (modelOperation.current || operating.current) return;
    modelOperation.current = true; setModelLoading(true); setError('');
    try {
      const selected = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择提供动作和表情的 Live2D 模型', properties: ['openFile'], filters: [{ name: 'Live2D 模型', extensions: ['json', 'wmdl'] }] });
      const path = selected?.filePaths?.[0];
      if (selected?.canceled || !path) return;
      if (!services?.fileAccess) throw new Error('文件服务不可用，请重新打开项目。');
      const result = await new Live2DPerformanceSourceReader(services.fileAccess,
        reference => resolveLocalModelReadPath(reference, services.fileAccess, services.projectResources)).read(path);
      if (result.status !== 'ready') throw new Error('模型无法读取，请选择 model.json、model3.json 或 WMDL 模型。');
      setModels(previous => new Map(previous).set(path, result));
      return { model: path, result };
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return undefined; }
    finally { modelOperation.current = false; setModelLoading(false); }
  };
  const packageOptions = useMemo(() => [...drafts.values()].map(editor => ({
    value: editor.value.id, label: `${editor.value.name || '新动作包'}${isDirty(editor) ? ' · 未保存' : ''}`,
  })), [drafts]);
  return { services, packages, templates, project, session, current, dirty, loading, busy: busy || modelLoading,
    error, saving, models, modelLoading, packageOptions, choice, choose, update, create, save, run, pickModel,
    refresh, forget, setError };
}

export type PerformancePackageEditor = ReturnType<typeof usePerformancePackageEditor>;
