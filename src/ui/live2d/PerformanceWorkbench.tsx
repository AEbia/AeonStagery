import { useId, useMemo, useRef, useState } from 'react';
import { IconActivity, IconRedo, IconSave, IconUndo, IconX } from '../icons';
import { FormSelect } from '../FormSelect';
import { useModalDialog } from '../hooks/useModalDialog';
import type { PerformanceItem } from './performanceBrowserModel';
import { leafName } from './performanceBrowserModel';
import { usePerformancePackageEditor } from './resources/usePerformancePackageEditor';
import { PerformancePackageWorkspace } from './resources/PerformancePackageWorkspace';
import { PerformancePackageManager, exportPerformancePackage } from './resources/PerformancePackageManager';
import { PerformanceResourcePreview } from './resources/PerformanceResourcePreview';
import './performanceWorkbench.css';

function UnsavedChangesDialog({ busy, error, onSave, onDiscard, onContinue }: {
  busy: boolean; error: string; onSave: () => void; onDiscard: () => void; onContinue: () => void;
}) {
  const id = useId();
  const dialog = useModalDialog(() => { if (!busy) onContinue(); });
  return <div className="performance-workbench__confirmation-overlay">
    <div ref={dialog} className="performance-workbench__confirmation" role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} tabIndex={-1}>
      <h2 id={`${id}-title`}>要保存动作包吗？</h2>
      <p id={`${id}-description`}>角色、资源选择和说明还有未保存的修改。</p>
      {error && <p className="performance-workbench__error" role="alert">{error}</p>}
      <div><button className="btn" type="button" disabled={busy} onClick={onContinue}>继续编辑</button><button className="btn" type="button" disabled={busy} onClick={onDiscard}>放弃修改并关闭</button><button className="btn btn--primary" type="button" disabled={busy} onClick={onSave}>{busy ? '正在保存…' : '保存并关闭'}</button></div>
    </div>
  </div>;
}

/** One package authoring surface; model selection and preview actors have separate ownership. */
export function PerformanceWorkbench({ onClose, projectName }: { onClose: () => void; projectName?: string }) {
  const id = useId();
  const editor = usePerformancePackageEditor();
  const [manager, setManager] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [preview, setPreview] = useState<{ item: PerformanceItem; playbackId: number } | null>(null);
  const [previewActor, setPreviewActor] = useState('');
  const firstControl = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (editor.busy) return;
    if (editor.dirty) setConfirmClose(true); else onClose();
  };
  const dialog = useModalDialog(() => { if (preview) setPreview(null); else close(); }, true, firstControl);
  const modelOptions = useMemo(() => [...editor.models.keys()].map(value => ({ value, label: leafName(value) })), [editor.models]);
  const save = async () => {
    const result = await editor.save();
    if (result) setPreview(null);
    return result;
  };
  return <div className="performance-workbench-overlay">
    <div ref={dialog} className="performance-workbench" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
        const key = event.key.toLowerCase();
        if (key === 's' && !event.shiftKey) {
          event.preventDefault(); event.stopPropagation();
          if (!confirmClose && !editor.busy && editor.dirty) void save();
        } else if (key === 'z' || (key === 'y' && !event.shiftKey)) {
          // Text fields keep their native editing history; package history owns structural edits.
          if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')) return;
          event.preventDefault(); event.stopPropagation();
          if (!confirmClose) { if (key === 'y' || event.shiftKey) editor.redo(); else editor.undo(); }
        }
      }}>
      <header className="performance-workbench__header">
        <div className="performance-workbench__identity"><IconActivity width={21} height={21} aria-hidden="true" /><h1 id={`${id}-title`}>Live2D 动作</h1></div>
        <span className="performance-workbench__project">{projectName ?? editor.project?.metadata.name ?? '未打开项目'}</span>
        <button className="btn btn--icon" type="button" aria-label="关闭动作工作台" disabled={editor.busy} onClick={close}><IconX width={19} height={19} aria-hidden="true" /></button>
      </header>
      <div className="performance-workbench__toolbar">
        <label>编辑动作包<FormSelect aria-label="编辑动作包" value={editor.choice} disabled={editor.busy || editor.loading} options={editor.packageOptions} placeholder="创建或打开动作包" onChange={value => { editor.choose(value); setPreview(null); }} /></label>
        <button ref={firstControl} className="btn" type="button" disabled={editor.busy || editor.loading} onClick={() => { editor.create(); setPreview(null); }}>新建动作包</button>
        <button className="btn" type="button" disabled={editor.busy || !editor.current?.baseManifest || editor.dirty} onClick={() => void editor.run(() => exportPerformancePackage(editor))}>导出 ZIP</button>
        <div className="performance-workbench__history" role="group" aria-label="动作包编辑历史">
          <button className="btn btn--icon" type="button" aria-label="撤销动作包编辑" title="撤销（Ctrl / ⌘ Z）" aria-keyshortcuts="Control+Z Meta+Z" disabled={editor.busy || !editor.canUndo} onClick={editor.undo}><IconUndo width={16} height={16} aria-hidden="true" /></button>
          <button className="btn btn--icon" type="button" aria-label="重做动作包编辑" title="重做（Ctrl / ⌘ Shift Z）" aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" disabled={editor.busy || !editor.canRedo} onClick={editor.redo}><IconRedo width={16} height={16} aria-hidden="true" /></button>
        </div>
        <button className="btn performance-workbench__manage" type="button" aria-expanded={manager} aria-controls={`${id}-manager`} disabled={editor.busy} onClick={() => setManager(value => !value)}>{manager ? '收起管理' : '导入与管理'}</button>
      </div>
      <div className="performance-workbench__body">
        <div id={`${id}-manager`} hidden={!manager}>{manager && <PerformancePackageManager editor={editor} />}</div>
        {!editor.packages ? <div className="performance-workbench__notice" role="alert">动作包服务不可用，请重新打开项目。</div>
          : editor.loading && !editor.current ? <div className="performance-workbench__loading" role="status" aria-label="正在读取动作包"><span /><span /><span /></div>
            : <>
              {!editor.project && <p className="performance-workbench__notice">打开项目后即可保存动作包。</p>}
              <PerformancePackageWorkspace key={editor.current?.id} editor={editor} onPreview={item => setPreview(previous => ({ item, playbackId: (previous?.playbackId ?? 0) + 1 }))} />
            </>}
      </div>
      {preview && <div className="performance-workbench__preview-drawer">
          <button className="btn btn--icon performance-workbench__close-preview" type="button" aria-label="收起效果预览" onClick={() => setPreview(null)}><IconX width={17} height={17} aria-hidden="true" /></button>
          <PerformanceResourcePreview item={preview.item} playbackId={preview.playbackId} modelOptions={modelOptions} actor={previewActor} onActorChange={setPreviewActor} onClose={() => setPreview(null)} />
      </div>}
      <footer className="performance-workbench__footer">
        {editor.error && <span className="performance-workbench__error" role="alert">{editor.error}</span>}
        {editor.error && !editor.current && <button className="btn" type="button" disabled={editor.busy} onClick={editor.refresh}>重试</button>}
        <button className="btn" type="button" disabled={editor.busy} onClick={close}>关闭</button>
        <button className="btn btn--primary" type="button" title="保存所有修改的动作包（Ctrl / ⌘ S）" aria-keyshortcuts="Control+S Meta+S" disabled={editor.busy || !editor.dirty || !editor.project || !editor.packages} onClick={() => void save()}><IconSave width={15} height={15} aria-hidden="true" />{editor.saving ? '正在保存…' : '保存动作包'}</button>
      </footer>
    </div>
    {confirmClose && <UnsavedChangesDialog busy={editor.busy} error={editor.error} onContinue={() => setConfirmClose(false)} onDiscard={onClose} onSave={() => { void save().then(saved => { if (saved) onClose(); }); }} />}
  </div>;
}
