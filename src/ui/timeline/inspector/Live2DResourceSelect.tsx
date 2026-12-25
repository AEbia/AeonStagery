import { eventBus } from '../../../api/events';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SearchableSelectProps } from '../../SearchableSelect';
import type { Live2DPerformanceKind } from '../../../engine/runtime/Live2DRuntimeContracts';
import type { InspectorPerformanceCatalog } from './useModelData';
import { PerformanceBrowser } from '../../live2d/PerformanceBrowser';
import { performanceItems, leafName, type PerformanceItem } from '../../live2d/performanceBrowserModel';
import { PerformancePreviewHost } from '../../live2d/PerformancePreviewHost';
import { useOutsidePointerDown } from '../../hooks/useOutsidePointerDown';
import { IconChevronDown, IconX } from '../../icons';

export function resolveCharacterModelHints(
  charId: string | undefined,
  charMeta: { id?: string; name?: string; model?: string } | undefined,
  targetModelPath: string | undefined,
): { preferredGroup?: string } {
  const rawPath = targetModelPath || charMeta?.model || '';
  const modelPath = rawPath.replace(/\\/g, '/');

  let preferredGroup: string | undefined;

  // 1. Try to extract band/char from modelPath, e.g. .../figure/mygo/anon/live_01/...
  const figureMatch = modelPath.match(/(?:figure|models?|live2d)\/([^/]+)\/([^/]+)/i);
  if (figureMatch) {
    preferredGroup = `${figureMatch[1]}/${figureMatch[2]}`;
  }

  // 2. If no preferredGroup from path pattern, check if charId or name is available
  if (!preferredGroup && charId) {
    preferredGroup = charId;
  }

  return { preferredGroup };
}

interface Live2DResourceSelectProps extends Omit<SearchableSelectProps, 'onPreview' | 'options' | 'loading'> {
  charId?: string;
  character?: { id?: string; name?: string; model?: string };
  modelPath?: string;
  kind: Live2DPerformanceKind;
  performanceCatalog: InspectorPerformanceCatalog;
}

export function Live2DResourceSelect({ charId, character, modelPath, kind, performanceCatalog, ...props }: Live2DResourceSelectProps) {
  const model = modelPath || character?.model || '';
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<{ item: PerformanceItem; play: boolean; id: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const attempt = useRef(0);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const id = useId();
  const [position, setPosition] = useState({ left: 0, top: 0, maxHeight: 500, width: 360 });
  const close = () => { attempt.current++; setOpen(false); setPreviewOpen(false); setPending(false); props.onOpenChange?.(false); };
  useOutsidePointerDown(anchorRef, close, [overlayRef, panelRef, ...(props.additionalInsideRefs ?? [])]);
  useEffect(() => { attempt.current++; setPreview(null); setPreviewOpen(false); setPending(false); setError(''); return () => { attempt.current++; }; }, [model, kind, charId]);
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(360, window.innerWidth - 16);
      const top = rect.bottom + 4 + 440 <= window.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - 500);
      const next = { width, left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)), top, maxHeight: window.innerHeight - top - 8 };
      setPosition(current => current.width === next.width && current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight ? current : next);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && !event.target.contains(anchorRef.current)) return;
      update();
    };
    update(); window.addEventListener('resize', update); window.addEventListener('scroll', onScroll, true);
    overlayRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', onScroll, true); };
  }, [open]);
  const hints = resolveCharacterModelHints(charId, character, model);
  const items = useMemo(() => performanceCatalog.snapshot ? performanceItems(performanceCatalog.snapshot, model, hints.preferredGroup, false, character?.name).filter(item => item.kind === kind && !item.browseOnly) : [], [performanceCatalog.snapshot, model, hints.preferredGroup, kind, character?.name]);
  const closePreview = () => { setPreviewOpen(false); if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus(); };
  const choose = async (item: PerformanceItem) => {
    const request = ++attempt.current;
    setPending(true); setError('');
    try {
      const result = await performanceCatalog.select(kind, item.key);
      if (request !== attempt.current) return;
      if (!result.ok) { setError('此资源已不可用。请关闭后重新选择，或在设置的 Live2D动作资源页查看问题。'); return; }
      onChangeRef.current(result.kind === 'motion' ? result.value.key : result.value); close(); triggerRef.current?.focus();
    } catch (cause) { if (request === attempt.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (request === attempt.current) setPending(false); }
  };
  return <div ref={anchorRef} className="live2d-resource-select">
    {props.label && <label id={`${id}-label`}>{props.label}</label>}
    <div className="performance-picker__field"><button ref={triggerRef} type="button" className="btn performance-picker__trigger" role="combobox" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-haspopup="dialog" aria-labelledby={props.label ? `${id}-label` : undefined} data-testid={props.dataTestId}
      onClick={() => { if (open) close(); else { setOpen(true); setError(''); performanceCatalog.refresh(); props.onOpenChange?.(true); } }}>
      <span>{props.triggerLabel || leafName(props.value) || props.placeholder || '选择资源'}</span><IconChevronDown width={14} height={14} />
    </button>
    {props.clearable && props.value && <button type="button" className="btn btn--icon" aria-label={`清除${props.label || '选择'}`} onClick={() => { close(); props.onChange(''); }}><IconX width={14} height={14} /></button>}
    </div>
    {open && createPortal(<div ref={element => { overlayRef.current = element; props.onOverlayElementChange?.(element); }} id={id} role="dialog" aria-label={kind === 'motion' ? '选择动作' : '选择表情'} className="performance-picker" style={{ position: 'fixed', ...position }}
      onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); close(); triggerRef.current?.focus(); } }}>
      <strong>{character?.name || charId || '角色'} · {kind === 'motion' ? '动作' : '表情'}</strong>
      <p className="performance-picker__hint">活动模型：{model || '未配置'}。分组优先展示同名角色；实际调用按原模型资源、模型默认归属、动作包顺序解析。</p>
      <button className="btn" type="button" onClick={() => { close(); void eventBus.emit('ui:openPerformanceWorkbench'); }}>编辑动作包</button>
      {props.clearable && <button type="button" className="btn" onClick={() => { props.onChange(''); close(); }}>{props.clearLabel || '清除'}</button>}
      {performanceCatalog.loading ? <p role="status">正在读取资源…</p> : <fieldset disabled={pending} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <PerformanceBrowser items={items} value={props.value} onSelect={item => void choose(item)}
          onPreview={model ? item => { setPreviewOpen(true); setPreview(previous => ({ item, play: true, id: (previous?.id ?? 0) + 1 })); } : undefined}
          onDetails={item => { setPreviewOpen(true); setPreview(previous => ({ item, play: false, id: (previous?.id ?? 0) + 1 })); }} />
      </fieldset>}
      {error && <p role="alert">{error}</p>}
      {performanceCatalog.snapshot?.status === 'failed' && <p role="alert">模型读取失败。请在 Live2D动作资源页检查文件路径。</p>}

    </div>, document.body)}
      {preview && <PerformancePreviewHost detailsInOverlay item={preview.item} playbackId={preview.id} play={preview.play} open={previewOpen} anchorRef={anchorRef} overlayRef={overlayRef} panelRef={panelRef} onClose={closePreview} onExited={() => { if (!previewOpen) setPreview(null); }} />}
  </div>;
}
