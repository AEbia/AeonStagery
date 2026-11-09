import './template-performance-profile-editor.css';
import { useOptionalApp } from '../context/AppContext';
import { PerformancePreviewHost } from '../live2d/PerformancePreviewHost';
import { leafName, type PerformanceItem } from '../live2d/performanceBrowserModel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TemplatePerformanceProfileAuthoringService, PerformanceAnnotationTemplateDraft, EditablePerformanceAnnotationTarget } from '../../services/template-package/TemplatePerformanceProfileAuthoring';
import { performanceAnnotationIdentity, assertStablePerformanceReference, type PerformanceAnnotation, type PerformanceAnnotationDocument } from '../../services/live2d/PerformanceAnnotations';
import { FormSelect } from '../FormSelect';

type ResourceOption = Awaited<ReturnType<TemplatePerformanceProfileAuthoringService['listAnnotationResources']>>[number];
interface Props {
  readonly service: TemplatePerformanceProfileAuthoringService;
  readonly revision: number;
  readonly onDirtyChange?: (dirty: boolean) => void;
}

/** Exact identity authoring shares the established settings entry with legacy profiles. */
export function PerformanceAnnotationEditor({ service, revision, onDirtyChange }: Props) {
  const { targets } = useMemo(() => ({ targets: service.listAnnotationTargets(), revision }), [service, revision]);
  const [draft, setDraft] = useState<PerformanceAnnotationTemplateDraft | null>(() => targets[0] ?? null);
  const [source, setSource] = useState<PerformanceAnnotationDocument | undefined>(() => targets[0]?.document);
  const [originalTemplateId, setOriginalTemplateId] = useState<string | undefined>(() => targets[0]?.templateId);
  const [baseline, setBaseline] = useState(() => JSON.stringify(targets[0] ?? null));
  const [resources, setResources] = useState<readonly ResourceOption[]>([]);
  const app = useOptionalApp();
  const [selectedResources, setSelectedResources] = useState<Set<number>>(new Set());
  const [resourceSearch, setResourceSearch] = useState('');
  const [modelFilter, setModelFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [resourcePage, setResourcePage] = useState(0);
  const [annotationPage, setAnnotationPage] = useState(0);
  const [preview, setPreview] = useState<{ item: PerformanceItem; id: number } | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [draftKind, setDraftKind] = useState<PerformanceAnnotation['kind']>('motion');
  const [draftSource, setDraftSource] = useState<'modelEntry' | 'externalFile'>('modelEntry');
  const [draftReference, setDraftReference] = useState('');
  const [draftKey, setDraftKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const dirty = JSON.stringify(draft) !== baseline;
  const observedRevision = useRef(revision);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  const loadResources = useCallback(async () => {
    setLoading(true);
    try { setResources(await service.listAnnotationResources()); setSelectedResources(new Set()); setMessage(null); }
    catch (error) { setMessage({ error: true, text: `读取资源失败：${error instanceof Error ? error.message : String(error)}。请刷新重试。` }); }
    finally { setLoading(false); }
  }, [service]);
  useEffect(() => { void loadResources(); }, [loadResources, revision]); // retry always reads current declarations
  useEffect(() => {
    if (observedRevision.current === revision) return;
    observedRevision.current = revision;
    if (dirty || !originalTemplateId) return;
    const target = targets.find(item => item.templateId === originalTemplateId && item.document.id === source?.id);
    if (!target) { setDraft(null); setSource(undefined); setOriginalTemplateId(undefined); setBaseline('null'); return; }
    setDraft(structuredClone(target)); setSource(target.document); setBaseline(JSON.stringify(target));
  }, [targets, originalTemplateId, source?.id, dirty, revision]);
  const choose = (target: EditablePerformanceAnnotationTarget) => {
    if (dirty && !window.confirm('资源说明有未保存修改。继续会丢弃这些修改，是否继续？')) return;
    setDraft(structuredClone(target)); setSource(target.document); setOriginalTemplateId(target.templateId);
    setBaseline(JSON.stringify(target)); setMessage(null);
  };
  const create = () => {
    if (dirty && !window.confirm('资源说明有未保存修改。继续会丢弃这些修改，是否继续？')) return;
    setDraft(service.createAnnotationDraft()); setSource(undefined); setOriginalTemplateId(undefined); setBaseline(''); setMessage(null);
  };
  const referenceOf = (resource: PerformanceAnnotation['resource']) => resource.kind === 'modelEntry' ? resource.model : '独立文件';
  const nameOf = (resource: PerformanceAnnotation['resource']) => resource.kind === 'modelEntry' ? resource.key : resource.file;
  const identities = new Set(resources.map(resource => performanceAnnotationIdentity(resource.kind, resource.resource)));
  const matches = (resource: PerformanceAnnotation['resource'], text = '') => (!modelFilter || referenceOf(resource) === modelFilter)
    && `${nameOf(resource)} ${text}`.toLocaleLowerCase().includes(resourceSearch.toLocaleLowerCase());
  const filteredResources = resources.map((resource, index) => ({ resource, index })).filter(({ resource }) => matches(resource.resource));
  const filteredAnnotations = draft?.document.annotations.filter(annotation => matches(annotation.resource, annotation.description)
    && (statusFilter === 'all' || (statusFilter === 'missing') === !identities.has(performanceAnnotationIdentity(annotation.kind, annotation.resource)))) ?? [];
  const visibleResourcePage = Math.min(resourcePage, Math.max(0, Math.ceil(filteredResources.length / 12) - 1));
  const visibleAnnotationPage = Math.min(annotationPage, Math.max(0, Math.ceil(filteredAnnotations.length / 12) - 1));
  const addSelected = () => {
    if (!draft) return;
    const existing = new Set(draft.document.annotations.map(annotation => performanceAnnotationIdentity(annotation.kind, annotation.resource)));
    const additions: PerformanceAnnotation[] = [];
    for (const index of selectedResources) {
      const resource = resources[index];
      if (!resource) continue;
      const identity = performanceAnnotationIdentity(resource.kind, resource.resource);
      if (existing.has(identity)) continue;
      existing.add(identity);
      additions.push({ id: `annotation.${crypto.randomUUID()}`, kind: resource.kind, resource: resource.resource, description: '', resourceNamespace: resource.resourceNamespace });
    }
    setDraft({ ...draft, document: { ...draft.document, annotations: [...draft.document.annotations, ...additions] } });
    setSelectedResources(new Set());
  };
  const previewResource = async (kind: PerformanceAnnotation['kind'], resource: PerformanceAnnotation['resource']) => {
    const model = resource.kind === 'modelEntry' ? resource.model : resources.find(item => item.resource.kind === 'modelEntry')?.resource;
    const target = typeof model === 'string' ? model : model?.kind === 'modelEntry' ? model.model : '';
    if (!target) { setMessage({ error: true, text: '请先为场景角色配置模型，再预览独立文件。' }); return; }
    try {
      const external = resource.kind === 'externalFile' ? (await app?.services?.resourceAuthoring?.discoverPerformanceFiles())?.entries.find(entry => entry.identity.reference === resource.file && entry.identity.kind === kind) : undefined;
      if (resource.kind === 'externalFile' && !external) throw new Error('独立文件未找到，请刷新资源。');
      const key = nameOf(resource);
      setPreview(previous => ({ item: { id: key, key, name: leafName(key), model: target, kind, group: referenceOf(resource), source: '', external }, id: (previous?.id ?? 0) + 1 }));
    } catch (error) { setMessage({ error: true, text: String(error) }); }
  };
  const addUnresolved = () => {
    if (!draft) return;
    try {
      const reference = assertStablePerformanceReference(draftReference);
      if (draftSource === 'modelEntry' && !draftKey.trim()) throw new Error('请填写模型内的动作或表情名称。');
      const resource: PerformanceAnnotation['resource'] = draftSource === 'modelEntry' ? { kind: 'modelEntry', model: reference, key: draftKey } : { kind: 'externalFile', file: reference };
      setDraft({ ...draft, document: { ...draft.document, annotations: [...draft.document.annotations, {
        id: `annotation.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 7)}`, kind: draftKind, resource, description: '',
      }] } });
      setMessage(null); setDraftReference(''); setDraftKey('');
    } catch (error) { setMessage({ error: true, text: error instanceof Error ? error.message : String(error) }); }
  };
  const save = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      const result = await service.saveAnnotations({ draft, originalTemplateId, sourceDocument: source });
      setDraft(result); setSource(result.document); setOriginalTemplateId(result.templateId); setBaseline(JSON.stringify(result));
      setMessage({ error: false, text: '资源说明已保存' });
    } catch (error) { setMessage({ error: true, text: error instanceof Error ? error.message : String(error) }); }
    finally { setSaving(false); }
  };
  return <section ref={rootRef} className="performance-annotation-editor template-performance-editor" aria-label="资源说明">
    <header className="template-performance-editor__header"><h3>资源说明文档</h3></header>
    <div className="settings-dialog__actions performance-resources__footer">
      <button type="button" className="btn" disabled={saving} onClick={create}>新建资源说明</button>
    </div>
    {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    {draft ? <fieldset className="template-performance-editor__form" disabled={saving} aria-label="资源说明编辑">
      <div className="performance-resources__fields">
        <label className="settings-dialog__field-group"><span>说明文档</span><FormSelect aria-label="说明文档" value={originalTemplateId ? `${originalTemplateId}:${draft.document.id}` : ''}
          options={[...(!originalTemplateId ? [{ value: '', label: '未保存的新说明' }] : []), ...targets.map(target => ({ value: `${target.templateId}:${target.document.id}`, label: `${target.templateName} · ${target.document.name}` }))]}
          onChange={value => { const target = targets.find(item => `${item.templateId}:${item.document.id}` === value); if (target) choose(target); }} /></label>
        <label className="settings-dialog__field-group"><span>说明名称</span><input className="settings-dialog__input" value={draft.document.name} onChange={event => setDraft({ ...draft, templateName: originalTemplateId ? draft.templateName : event.target.value, document: { ...draft.document, name: event.target.value } })} /></label>
        <label className="settings-dialog__field-group"><span>保存位置</span><FormSelect aria-label="保存位置" value={draft.scope} disabled={!!originalTemplateId}
          options={[{ value: 'user', label: '本机模板库（可分发）' }, ...(service.canSaveProjectAnnotations() ? [{ value: 'project', label: '当前项目（优先使用）' }] : [])]}
          onChange={value => setDraft({ ...draft, scope: value === 'project' ? 'project' : 'user' })} /></label>
      </div>
      <div className="performance-resources__fields">
        <label>搜索资源或说明<input className="settings-dialog__input" type="search" value={resourceSearch} onChange={event => { setResourceSearch(event.target.value); setResourcePage(0); setAnnotationPage(0); }} /></label>
        <div className="settings-dialog__field-group"><span className="settings-dialog__field-label">模型</span><FormSelect aria-label="筛选说明的模型" value={modelFilter}
          onChange={value => { setModelFilter(value); setResourcePage(0); setAnnotationPage(0); }}
          options={[{ value: '', label: '全部模型' }, ...[...new Set([...resources.map(item => referenceOf(item.resource)), ...draft.document.annotations.map(item => referenceOf(item.resource))])].map(value => ({ value, label: value }))]} /></div>
        <div className="settings-dialog__field-group"><span className="settings-dialog__field-label">说明状态</span><FormSelect aria-label="说明状态" value={statusFilter}
          onChange={value => { setStatusFilter(value); setAnnotationPage(0); }} options={[{ value: 'all', label: '全部' }, { value: 'linked', label: '已找到资源' }, { value: 'missing', label: '未找到资源' }]} /></div>
      </div>
      <details><summary>选择资源，批量添加说明</summary>
        <div className="performance-resources__toolbar"><button type="button" className="btn" onClick={() => setSelectedResources(new Set(filteredResources.map(item => item.index)))}>全选筛选结果</button><button type="button" className="btn" onClick={() => setSelectedResources(new Set())}>清空选择</button></div>
        {filteredResources.slice(visibleResourcePage * 12, (visibleResourcePage + 1) * 12).map(({ resource, index }) => <label className="performance-annotation-editor__pick" key={index}><input type="checkbox" checked={selectedResources.has(index)} onChange={event => setSelectedResources(previous => { const next = new Set(previous); if (event.target.checked) next.add(index); else next.delete(index); return next; })} /><span title={resource.label}>{leafName(nameOf(resource.resource))} · {resource.kind === 'motion' ? '动作' : '表情'}</span></label>)}
        {filteredResources.length > 12 && <div className="performance-resources__toolbar"><button type="button" className="btn" disabled={!visibleResourcePage} onClick={() => setResourcePage(visibleResourcePage - 1)}>上一页资源</button><span>{visibleResourcePage + 1} / {Math.ceil(filteredResources.length / 12)}</span><button type="button" className="btn" disabled={(visibleResourcePage + 1) * 12 >= filteredResources.length} onClick={() => setResourcePage(visibleResourcePage + 1)}>下一页资源</button></div>}
        <button className="btn" type="button" disabled={!selectedResources.size || loading} onClick={addSelected}>添加说明 ({selectedResources.size})</button>
        <button className="btn" type="button" disabled={loading} onClick={() => void loadResources()}>刷新资源</button>
      </details>
      {!resources.length && !loading && <p className="template-performance-editor__empty">还没有可选资源。配置场景模型或安装动作文件后刷新。</p>}
      <details>
        <summary>添加尚未安装的资源</summary>
        <div className="performance-resources__fields">
          <label className="settings-dialog__field-group"><span>资源类型</span><FormSelect aria-label="草稿资源类型" value={draftKind} options={[{ value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={value => setDraftKind(value === 'expression' ? 'expression' : 'motion')} /></label>
          <label className="settings-dialog__field-group"><span>资源来源</span><FormSelect aria-label="草稿资源来源" value={draftSource} options={[{ value: 'modelEntry', label: '模型声明' }, { value: 'externalFile', label: '独立文件' }]} onChange={value => setDraftSource(value === 'externalFile' ? 'externalFile' : 'modelEntry')} /></label>
          <label className="settings-dialog__field-group"><span>{draftSource === 'modelEntry' ? '项目内模型路径' : '项目内文件路径'}</span><input className="settings-dialog__input" value={draftReference} onChange={event => setDraftReference(event.target.value)} /></label>
          {draftSource === 'modelEntry' && <label className="settings-dialog__field-group"><span>模型内名称</span><input className="settings-dialog__input" value={draftKey} onChange={event => setDraftKey(event.target.value)} /></label>}
        </div>
        <p>安装资源后自动关联。</p>
        <button className="btn" type="button" onClick={addUnresolved}>添加资源</button>
      </details>
      <div className="performance-annotation-editor__entries">
        {filteredAnnotations.slice(visibleAnnotationPage * 12, (visibleAnnotationPage + 1) * 12).map(annotation => <div key={annotation.id} className="performance-annotation-editor__entry">
          <strong>{annotation.kind === 'motion' ? '动作' : '表情'} · {annotation.resource.kind === 'modelEntry' ? leafName(annotation.resource.key) : leafName(annotation.resource.file)}</strong>
          <span>{resources.some(resource => performanceAnnotationIdentity(resource.kind, resource.resource) === performanceAnnotationIdentity(annotation.kind, annotation.resource)) ? (annotation.resource.kind === 'externalFile' ? '仅浏览、不可应用' : '已找到资源') : '未找到资源'}</span>
          <button type="button" className="btn" onClick={() => void previewResource(annotation.kind, annotation.resource)}>预览</button>
          <label className="settings-dialog__field-group"><span>资源说明</span><textarea className="settings-dialog__input" aria-label={`资源说明 ${annotation.resource.kind === 'modelEntry' ? annotation.resource.key : annotation.resource.file}`} value={annotation.description}
            onChange={event => setDraft({ ...draft, document: { ...draft.document, annotations: draft.document.annotations.map(item => item.id === annotation.id ? { ...item, description: event.target.value } : item) } })} /></label>
          <button className="btn" type="button" onClick={() => setDraft({ ...draft, document: { ...draft.document, annotations: draft.document.annotations.filter(item => item.id !== annotation.id) } })}>删除说明</button>
        </div>)}
      </div>
      {filteredAnnotations.length > 12 && <div className="performance-resources__toolbar"><button type="button" className="btn" disabled={!visibleAnnotationPage} onClick={() => setAnnotationPage(visibleAnnotationPage - 1)}>上一页说明</button><span>{visibleAnnotationPage + 1} / {Math.ceil(filteredAnnotations.length / 12)}</span><button type="button" className="btn" disabled={(visibleAnnotationPage + 1) * 12 >= filteredAnnotations.length} onClick={() => setAnnotationPage(visibleAnnotationPage + 1)}>下一页说明</button></div>}
      {preview && <PerformancePreviewHost item={preview.item} playbackId={preview.id} anchorRef={rootRef} overlayRef={rootRef} panelRef={panelRef} onClose={() => setPreview(null)} />}
      <button type="button" className="btn" onClick={() => { void service.exportAnnotationFile(draft, source).catch(error => setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })); }}>导出说明</button>
      <button type="button" className="btn btn--primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存资源说明'}</button>
    </fieldset> : <p className="template-performance-editor__empty">新建资源说明，为模型资源、独立文件或未安装资源填写解释。</p>}
  </section>;
}
