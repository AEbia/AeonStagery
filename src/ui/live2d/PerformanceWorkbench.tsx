import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { IconActivity, IconRedo, IconSave, IconUndo, IconX } from '../icons';
import { FormSelect } from '../FormSelect';
import { useModalDialog } from '../hooks/useModalDialog';
import type { PerformanceWorkbenchContext } from '../hooks/useAppDialogs';
import type { PerformanceItem } from './performanceBrowserModel';
import { leafName } from './performanceBrowserModel';
import { usePerformancePackageEditor } from './resources/usePerformancePackageEditor';
import { PerformancePackageWorkspace } from './resources/PerformancePackageWorkspace';
import { PerformancePackageManager, exportPerformancePackage } from './resources/PerformancePackageManager';
import {
  getRememberedPreviewActor,
  rememberPreviewActor,
  resolveInitialWorkbenchTarget,
  type InitialWorkbenchTarget,
} from './resources/workbenchSceneModels';
import { PUBLIC_ROLE } from './resources/workbenchPackageOperations';
import './performanceWorkbench.css';

export type { PerformanceWorkbenchContext } from '../hooks/useAppDialogs';

function UnsavedChangesDialog({ busy, error, onSave, onDiscard, onContinue }: {
  busy: boolean; error: string; onSave: () => void; onDiscard: () => void; onContinue: () => void;
}) {
  const id = useId();
  const dialog = useModalDialog(() => { if (!busy) onContinue(); });
  return <div className="performance-workbench__confirmation-overlay">
    <div ref={dialog} className="performance-workbench__confirmation" role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} tabIndex={-1}>
      <h2 id={`${id}-title`}>关闭前要保存吗？</h2>
      <p id={`${id}-description`}>角色、已选动作和说明还有未保存的修改。</p>
      {error && <p className="performance-workbench__error" role="alert">{error}</p>}
      <div><button className="btn" type="button" disabled={busy} onClick={onContinue}>继续编辑</button><button className="btn" type="button" disabled={busy} onClick={onDiscard}>不保存并关闭</button><button className="btn btn--primary" type="button" disabled={busy} onClick={onSave}>{busy ? '正在保存…' : '保存并关闭'}</button></div>
    </div>
  </div>;
}

/** One lean package authoring surface with scene character/model awareness. */
export function PerformanceWorkbench({ onClose, projectName, initialContext }: {
  onClose: () => void;
  projectName?: string;
  initialContext?: PerformanceWorkbenchContext;
}) {
  const id = useId();
  const editor = usePerformancePackageEditor();
  const [manager, setManager] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [preview, setPreview] = useState<{ item: PerformanceItem; playbackId: number } | null>(null);
  const [previewActor, setPreviewActorState] = useState(() => initialContext?.modelPath?.trim() || getRememberedPreviewActor(editor.project?.rootPath));
  const [appliedTarget, setAppliedTarget] = useState<InitialWorkbenchTarget | null>(null);
  const appliedContextRef = useRef<PerformanceWorkbenchContext | undefined>(undefined);
  const firstControl = useRef<HTMLButtonElement>(null);

  const { choose: choosePackage, project } = editor;
  const setPreviewActor = useCallback((actor: string) => {
    setPreviewActorState(actor);
    rememberPreviewActor(project?.rootPath, actor);
  }, [project?.rootPath]);

  useEffect(() => {
    if (editor.loading || !initialContext || appliedContextRef.current === initialContext) return;
    appliedContextRef.current = initialContext;
    const target = resolveInitialWorkbenchTarget(initialContext, editor.allDrafts, editor.session?.state.modelOwners);
    if (!target) return;
    setAppliedTarget(target);
    if (target.packageId && target.packageId !== editor.choice) {
      choosePackage(target.packageId);
    }
    if (target.previewActor) {
      setPreviewActor(target.previewActor);
    }
  }, [editor.loading, initialContext, editor.allDrafts, editor.session?.state.modelOwners, editor.choice, choosePackage, setPreviewActor]);

  const close = () => {
    if (editor.busy) return;
    if (editor.dirty) setConfirmClose(true); else onClose();
  };
  const dialog = useModalDialog(() => {
    if (preview) setPreview(null);
    else if (manager) setManager(false);
    else close();
  }, true, firstControl);

  const modelOptions = useMemo(() => {
    const options: { value: string; label: string; title?: string }[] = [];
    const seen = new Set<string>();
    for (const item of editor.sceneModels) {
      if (seen.has(item.model)) continue;
      seen.add(item.model);
      options.push({ value: item.model, label: item.label, title: item.model });
    }
    for (const value of editor.models.keys()) {
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: leafName(value), title: value });
    }
    for (const value of editor.recentModels) {
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: leafName(value), title: value });
    }
    return options;
  }, [editor.sceneModels, editor.models, editor.recentModels]);

  const save = async () => {
    const result = await editor.save();
    if (result) setPreview(null);
    return result;
  };
  const projectLabel = projectName ?? editor.project?.metadata.name;
  const draft = editor.current;
  const isWelcomeDraft = !!draft && !draft.baseManifest && !draft.name.trim()
    && !draft.roles.length && !editor.canUndo && !editor.canRedo;
  const showPackageSelector = !isWelcomeDraft || editor.packageOptions.length > 1;
  const showEditingTools = !isWelcomeDraft;
  const exportTitle = !draft?.baseManifest
    ? '保存动作包后可导出 ZIP'
    : editor.dirty ? '保存修改后可导出 ZIP' : '导出当前动作包为 ZIP';

  const packageSummary = useMemo(() => {
    if (!draft || !draft.roles.length) return '';
    const namedCount = draft.roles.filter(role => role.name !== PUBLIC_ROLE).length;
    const missing = draft.entries.filter(entry => !entry.description?.trim()).length;
    const roleLabel = namedCount > 0 ? `${namedCount} 角色` : '公共动作';
    if (!draft.entries.length) return roleLabel;
    return `${roleLabel} · ${draft.entries.length} 项${missing > 0 ? ` · ${missing} 未写` : ' · 已齐'}`;
  }, [draft]);

  const activeInitialRole = appliedTarget && (!appliedTarget.packageId || appliedTarget.packageId === draft?.id)
    ? appliedTarget.roleName
    : undefined;
  const activeInitialEntry = appliedTarget && (!appliedTarget.packageId || appliedTarget.packageId === draft?.id)
    ? appliedTarget.entryId
    : undefined;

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
        <div className="performance-workbench__identity">
          <IconActivity width={18} height={18} aria-hidden="true" />
          <h1 id={`${id}-title`}>Live2D 动作</h1>
          {projectLabel && <span className="performance-workbench__project">{projectLabel}</span>}
        </div>
        <div className="performance-workbench__header-actions">
          {showEditingTools && <>
            <button ref={firstControl} className="btn" type="button" disabled={editor.busy || editor.loading} onClick={() => { editor.create(); setPreview(null); setManager(false); }}>新建动作包</button>
            <button className="btn" type="button" title={exportTitle} disabled={editor.busy || !draft?.baseManifest || editor.dirty} onClick={() => void editor.run(() => exportPerformancePackage(editor))}>导出 ZIP</button>
            <div className="performance-workbench__history" role="group" aria-label="撤销与重做">
              <button className="btn btn--icon" type="button" aria-label="撤销" title="撤销（Ctrl / ⌘ Z）" aria-keyshortcuts="Control+Z Meta+Z" disabled={editor.busy || !editor.canUndo} onClick={editor.undo}><IconUndo width={15} height={15} aria-hidden="true" /></button>
              <button className="btn btn--icon" type="button" aria-label="重做" title="重做（Ctrl / ⌘ Shift Z）" aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y" disabled={editor.busy || !editor.canRedo} onClick={editor.redo}><IconRedo width={15} height={15} aria-hidden="true" /></button>
            </div>
          </>}
          <button ref={showEditingTools ? undefined : firstControl} className="btn performance-workbench__manage" type="button" aria-expanded={manager} aria-controls={`${id}-manager`} disabled={editor.busy} onClick={() => { editor.setError(''); setManager(value => !value); }}>{manager ? '收起管理' : '导入与管理'}</button>
          <button className="btn btn--icon" type="button" aria-label="关闭 Live2D 动作面板" disabled={editor.busy} onClick={close}><IconX width={18} height={18} aria-hidden="true" /></button>
        </div>
      </header>
      {(showPackageSelector || (showEditingTools && draft)) && (
        <div className="performance-workbench__toolbar">
          {showPackageSelector && (
            <label className="performance-workbench__pkg-select">
              <span>当前动作包</span>
              <FormSelect aria-label="当前动作包" value={editor.choice} disabled={editor.busy || editor.loading} options={editor.packageOptions} placeholder="选择或新建动作包" onChange={value => { editor.choose(value); setPreview(null); setManager(false); }} />
            </label>
          )}
          {showEditingTools && draft && (
            <label className="performance-workbench__pkg-name">
              <span>名称</span>
              <input
                aria-label="动作包名称"
                value={draft.name}
                placeholder="给动作包起个名字"
                disabled={editor.busy}
                onChange={event => editor.update({ ...draft, name: event.target.value }, 'package-name')}
              />
            </label>
          )}
          {packageSummary && <span className="performance-workbench__summary">{packageSummary}</span>}
        </div>
      )}
      <div className="performance-workbench__body">
        {!editor.packages ? <div className="performance-workbench__notice" role="alert">暂时无法使用动作包功能，请重新打开项目。</div>
          : editor.loading && !draft ? <div className="performance-workbench__loading" role="status" aria-label="正在加载动作包"><span /><span /><span /></div>
            : <>
              {!editor.canSave && <p className="performance-workbench__notice">打开项目后即可保存动作包。</p>}
              <PerformancePackageWorkspace key={draft?.id} editor={editor}
                modelOptions={modelOptions} previewActor={previewActor} onPreviewActorChange={setPreviewActor}
                collectPreview={preview}
                initialRole={activeInitialRole}
                initialEntryId={activeInitialEntry}
                onPreview={item => setPreview(previous => ({ item, playbackId: (previous?.playbackId ?? 0) + 1 }))}
                onDismissPreview={() => setPreview(null)} />
            </>}
        {manager && (
          <div id={`${id}-manager`} className="performance-workbench__manager-overlay">
            <PerformancePackageManager editor={editor} onClose={() => setManager(false)} />
          </div>
        )}
      </div>
      <footer className="performance-workbench__footer">
        {editor.error && <span className="performance-workbench__error" role="alert">{editor.error}</span>}
        {editor.error && !draft && <button className="btn" type="button" disabled={editor.busy} onClick={editor.refresh}>重试</button>}
        <button className="btn" type="button" disabled={editor.busy} onClick={close}>关闭</button>
        <button className="btn btn--primary" type="button" title="保存所有未保存的动作包（Ctrl / ⌘ S）" aria-keyshortcuts="Control+S Meta+S" disabled={editor.busy || !editor.dirty || !editor.canSave || !editor.packages} onClick={() => void save()}><IconSave width={15} height={15} aria-hidden="true" />{editor.saving ? '正在保存…' : '保存动作包'}</button>
      </footer>
    </div>
    {confirmClose && <UnsavedChangesDialog busy={editor.busy} error={editor.error} onContinue={() => setConfirmClose(false)} onDiscard={onClose} onSave={() => { void save().then(saved => { if (saved) onClose(); }); }} />}
  </div>;
}
