import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Live2DPreviewViewport } from '../Live2DPreviewViewport';
import { resolvePerformancePreview } from '../resolvePerformancePreview';
import type { PerformanceItem } from '../performanceBrowserModel';
import type { PerformanceResourceData } from './usePerformanceResourceData';
import type { PerformanceDescriptionEditing } from './usePerformanceDescriptionEditing';
import { IconCheck } from '../../icons';
import { FormSelect } from '../../FormSelect';

type Preview = Awaited<ReturnType<typeof resolvePerformancePreview>>;
export function PerformanceResourceDetail({ item, data, editing, playbackId, active, onNext, onPrevious, position, notify, onCollect, onAssign, busy }: {
  item: PerformanceItem; data: PerformanceResourceData; editing: PerformanceDescriptionEditing; playbackId: number; active: boolean;
  onNext?: () => void; onPrevious?: () => void; position: string; notify: (error: string) => void; onCollect?: () => void; onAssign?: () => void; busy: boolean;
}) {
  const { fileAccess, projectResources, performancePackages, resourceAuthoring } = data.services ?? {};
  const services = useMemo(() => ({ fileAccess, projectResources, performancePackages, resourceAuthoring }), [fileAccess, projectResources, performancePackages, resourceAuthoring]);
  const identity = `${item.model}:${item.id}:${item.namespace ?? ''}:${item.sourceKey ?? ''}`;
  const [preview, setPreview] = useState<{ identity: string; result: Preview; model: string; kind: PerformanceItem['kind'] } | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [retry, setRetry] = useState(0);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const statusId = useId();
  const itemRef = useRef(item); itemRef.current = item;
  useEffect(() => {
    if (!active || !item.model) return;
    let cancelled = false; setPreviewError('');
    const current = itemRef.current;
    void resolvePerformancePreview(current, services, false).then(result => {
      if (!cancelled) setPreview({ identity, result, model: current.model, kind: current.kind });
    }, () => { if (!cancelled) setPreviewError('无法预览此动作，请确认文件路径及预览模型后重试。'); });
    return () => { cancelled = true; };
  }, [identity, services, retry, active, item.model]);
  const draft = editing.get(item);
  const current = preview?.identity === identity ? preview.result : undefined;
  const filePath = item.packageEntry?.reference ?? item.declaration?.file?.reference ?? item.external?.identity.reference;
  const navigate = async (action?: () => void) => {
    if (!action) return;
    if (!editing.canEdit(item) || await editing.save(item)) action();
  };
  return <section className="performance-library__detail" aria-label="资源详情">
    <div className="performance-library__navigation" aria-label="浏览资源">
      <span>{position}</span>
      <button className="btn" type="button" disabled={!onPrevious} onClick={() => void navigate(onPrevious)}>上一项</button>
      <button className="btn" type="button" disabled={!onNext} onClick={() => void navigate(onNext)}>下一项</button>
    </div>
    <h3 title={item.name}>{item.name}</h3>
    <p className="performance-library__hint">{item.namespace ? `动作包 · ${item.source} · 角色：${item.group}` : item.browseOnly ? '独立文件 · 仅预览' : `模型自带 · ${item.group === '当前角色' ? data.modelOptions.find(option => option.value === item.model)?.label ?? item.group : item.group}`}</p>
    {item.namespace && <label className="performance-resources__preview-model">预览模型<FormSelect aria-label="预览模型" value={data.model} placeholder="选择用于预览的模型"
      options={[...data.modelOptions, { value: '__browse-model__', label: '浏览其他模型文件…' }]}
      onChange={value => {
        if (value === '__browse-model__') void data.pickModel().catch(() => notify('无法打开模型文件，请重试。'));
        else data.setModel(value);
      }} /></label>}
    <div className="performance-library__preview">
      {!item.model ? <p>选择预览模型后可播放动作。现在即可填写说明。</p>
        : previewError ? <div role="alert"><p>{previewError}</p><button className="btn" type="button" onClick={() => setRetry(value => value + 1)}>重试预览</button></div>
          : preview && active && preview.model === item.model ? <Live2DPreviewViewport key={preview.model} modelPath={preview.model} kind={preview.kind} resourceKey={preview.result.key} resourceName={item.name} resource={preview.result.resource} playbackId={playbackId} open={!!current} />
            : <p role="status">正在加载预览…</p>}
    </div>
    <label className="performance-library__description"><span>说明</span>
      <textarea ref={textRef} className="settings-dialog__input" aria-label="资源说明" aria-describedby={editing.canEdit(item) ? `${statusId} ${statusId}-help` : statusId} readOnly={!editing.canEdit(item)}
        value={draft.text} placeholder={item.inheritedDescription?.text ?? '这个动作表达什么？'} onChange={event => editing.change(item, event.target.value)}
        onBlur={() => void editing.save(item)} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); editing.reset(item); }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            void editing.save(item).then(saved => { if (saved) { onNext?.(); textRef.current?.focus(); } });
          }
        }} />
    </label>
    {editing.canEdit(item) && <div className="performance-library__editing-tools">
      <span id={`${statusId}-help`}>Enter 保存并下一项 · Shift+Enter 换行 · Esc 撤销修改</span>
      <button className="btn" type="button" disabled={draft.status === 'saving' || (draft.text.trim() === draft.baseline && draft.status !== 'error')} onClick={() => void editing.save(item)}>保存说明</button>
    </div>}
    <div id={statusId} className="performance-library__save-status" role="status" data-error={draft.status === 'error' || undefined}>
      {draft.status === 'saving' ? '保存中…' : draft.status === 'saved' ? <><IconCheck width={12} height={12} />已保存</> : draft.status === 'error' ? <><span>保存失败：{draft.error}</span><button className="btn" type="button" onClick={() => void editing.save(item)}>重试保存</button></> : draft.text.trim() !== draft.baseline ? '待保存 · 离开输入框时自动保存' : null}
    </div>
    {!data.project ? <p className="performance-library__hint">打开项目后可编辑说明</p>
      : !editing.canEdit(item) ? <p className="performance-library__hint">将模型加入项目或外部素材库后可编辑说明</p>
        : !item.namespace && <p className="performance-library__hint">说明自动保存到本项目。</p>}
    {item.inheritedDescription && !draft.text && <p className="performance-library__hint">来自模板 {item.inheritedDescription.source}</p>}
    {onAssign && <button className="btn" type="button" disabled={!data.project || busy} onClick={() => {
      void editing.save(item).then(saved => { if (saved || !editing.canEdit(item)) onAssign(); });
    }}>分配角色…</button>}
    {onCollect && <button className="btn" type="button" disabled={!data.project || busy} onClick={() => {
      void editing.save(item).then(saved => { if (saved || !editing.canEdit(item)) onCollect(); });
    }}>收录此{item.kind === 'motion' ? '动作' : '表情'}…</button>}
    <details className="performance-library__file-info"><summary>文件路径</summary>
      {filePath && <p>动作文件 <code>{filePath}</code></p>}
      {item.model && <p>{item.namespace ? '预览模型' : '模型文件'} <code>{item.model}</code></p>}
    </details>
  </section>;
}
