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
  const [selectedResource, setSelectedResource] = useState('');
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
    try { setResources(await service.listAnnotationResources()); setMessage(null); }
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
  const addSelected = () => {
    const resource = resources[Number(selectedResource)];
    if (!draft || !selectedResource || !resource) return;
    setDraft({ ...draft, document: { ...draft.document, annotations: [...draft.document.annotations, {
      id: `annotation.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 7)}`,
      kind: resource.kind, resource: resource.resource, description: '', resourceNamespace: resource.resourceNamespace,
    }] } });
  };
  const addUnresolved = () => {
    if (!draft) return;
    try {
      const reference = assertStablePerformanceReference(draftReference);
      if (draftSource === 'modelEntry' && !draftKey.trim()) throw new Error('填写模型中的原始 key。');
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
  return <section className="performance-annotation-editor" aria-label="确切资源说明">
    <div className="template-performance-editor__section-header">
      <h3>确切资源说明</h3>
      <button type="button" className="btn" disabled={saving} onClick={create}>新建资源说明</button>
    </div>
    {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    {draft ? <fieldset className="template-performance-editor__form" disabled={saving} aria-label="资源说明编辑">
      <div className="template-performance-editor__selectors">
        <label className="template-performance-editor__field"><span>说明文档</span><FormSelect aria-label="说明文档" value={originalTemplateId ? `${originalTemplateId}:${draft.document.id}` : ''}
          options={[...(!originalTemplateId ? [{ value: '', label: '未保存的新说明' }] : []), ...targets.map(target => ({ value: `${target.templateId}:${target.document.id}`, label: `${target.templateName} · ${target.document.name}` }))]}
          onChange={value => { const target = targets.find(item => `${item.templateId}:${item.document.id}` === value); if (target) choose(target); }} /></label>
        <label className="template-performance-editor__field"><span>说明名称</span><input className="form-input" value={draft.document.name} onChange={event => setDraft({ ...draft, templateName: originalTemplateId ? draft.templateName : event.target.value, document: { ...draft.document, name: event.target.value } })} /></label>
        <label className="template-performance-editor__field"><span>保存位置</span><FormSelect aria-label="保存位置" value={draft.scope} disabled={!!originalTemplateId}
          options={[{ value: 'user', label: '本机模板库（可分发）' }, ...(service.canSaveProjectAnnotations() ? [{ value: 'project', label: '当前项目（优先使用）' }] : [])]}
          onChange={value => setDraft({ ...draft, scope: value === 'project' ? 'project' : 'user' })} /></label>
      </div>
      <div className="performance-annotation-editor__resource-picker">
        <label className="template-performance-editor__field"><span>从目录选择资源</span><FormSelect aria-label="从目录选择资源" value={selectedResource}
          options={[{ value: '', label: loading ? '正在读取资源…' : '选择模型资源或独立文件' }, ...resources.map((resource, index) => ({ value: String(index), label: resource.label }))]}
          onChange={setSelectedResource} /></label>
        <button className="btn" type="button" disabled={!selectedResource || loading} onClick={addSelected}>添加说明</button>
        <button className="btn" type="button" disabled={loading} onClick={() => void loadResources()}>刷新资源</button>
      </div>
      {!resources.length && !loading && <p className="template-performance-editor__empty">为场景角色配置模型或安装动作文件后刷新目录，也可按确切引用添加草稿。</p>}
      <details>
        <summary>为未安装资源添加草稿</summary>
        <div className="template-performance-editor__selectors">
          <label className="template-performance-editor__field"><span>资源类型</span><FormSelect aria-label="草稿资源类型" value={draftKind} options={[{ value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={value => setDraftKind(value === 'expression' ? 'expression' : 'motion')} /></label>
          <label className="template-performance-editor__field"><span>资源来源</span><FormSelect aria-label="草稿资源来源" value={draftSource} options={[{ value: 'modelEntry', label: '模型声明' }, { value: 'externalFile', label: '独立文件' }]} onChange={value => setDraftSource(value === 'externalFile' ? 'externalFile' : 'modelEntry')} /></label>
          <label className="template-performance-editor__field"><span>{draftSource === 'modelEntry' ? '稳定模型引用' : '稳定文件引用'}</span><input className="form-input" value={draftReference} onChange={event => setDraftReference(event.target.value)} /></label>
          {draftSource === 'modelEntry' && <label className="template-performance-editor__field"><span>原始 key</span><input className="form-input" value={draftKey} onChange={event => setDraftKey(event.target.value)} /></label>}
        </div>
        <p>安装资源后按完整引用和类型恢复关联。独立文件保留为目录资料，当前场景不支持应用。</p>
        <button className="btn" type="button" onClick={addUnresolved}>添加标注草稿</button>
      </details>
      <div className="performance-annotation-editor__entries">
        {draft.document.annotations.map(annotation => <div key={annotation.id} className="performance-annotation-editor__entry">
          <strong>{annotation.kind === 'motion' ? '动作' : '表情'} · {annotation.resource.kind === 'modelEntry' ? `${annotation.resource.model} · ${annotation.resource.key}` : annotation.resource.file}</strong>
          <span>{resources.some(resource => performanceAnnotationIdentity(resource.kind, resource.resource) === performanceAnnotationIdentity(annotation.kind, annotation.resource)) ? (annotation.resource.kind === 'externalFile' ? '已发现独立文件 · 当前场景不支持应用' : '已关联模型资源') : '未解析草稿 · 保留确切引用与说明'}</span>
          <label className="template-performance-editor__field"><span>资源说明</span><textarea className="form-input" aria-label={`资源说明 ${annotation.resource.kind === 'modelEntry' ? annotation.resource.key : annotation.resource.file}`} value={annotation.description}
            onChange={event => setDraft({ ...draft, document: { ...draft.document, annotations: draft.document.annotations.map(item => item.id === annotation.id ? { ...item, description: event.target.value } : item) } })} /></label>
          <button className="btn" type="button" onClick={() => setDraft({ ...draft, document: { ...draft.document, annotations: draft.document.annotations.filter(item => item.id !== annotation.id) } })}>删除说明</button>
        </div>)}
      </div>
      <button type="button" className="btn" onClick={() => { void service.exportAnnotationFile(draft, source).catch(error => setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })); }}>导出说明 manifest.v2.json</button>
      <button type="button" className="btn btn--primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存资源说明'}</button>
    </fieldset> : <p className="template-performance-editor__empty">新建资源说明，为模型资源、独立文件或未安装资源填写解释。</p>}
  </section>;
}
