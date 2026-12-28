import { eventBus } from '../../../api/events';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SearchableSelectProps } from '../../SearchableSelect';
import type { Live2DPerformanceKind } from '../../../engine/runtime/Live2DRuntimeContracts';
import type { InspectorPerformanceCatalog } from './useModelData';
import { useOptionalApp } from '../../context/AppContext';
import { PerformanceBrowser, type PerformancePreviewTrigger } from '../../live2d/PerformanceBrowser';
import {
  formatPerformanceTriggerLabel,
  performanceItems,
  type PerformanceItem,
} from '../../live2d/performanceBrowserModel';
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

/** Preserve extra resource-motion fields (such as fadeInSeconds) when swapping motion keys. */
export function buildResourceMotionValue(
  currentMotion: unknown,
  key: string,
): Record<string, unknown> {
  if (
    currentMotion
    && typeof currentMotion === 'object'
    && !Array.isArray(currentMotion)
    && (currentMotion as { kind?: unknown }).kind === 'resource'
  ) {
    return { ...(currentMotion as Record<string, unknown>), kind: 'resource', key };
  }
  return { kind: 'resource', key };
}

export interface PerformanceResourceParamsLike {
  readonly target?: unknown;
  readonly motion?: unknown;
  readonly expression?: unknown;
  readonly lookAt?: unknown;
  readonly blink?: unknown;
}

/**
 * Unified statement-param patch builder for motion & expression pickers across
 * ActionInspector, StatementQuickControls, and CompanionPerformancePickers.
 */
export function buildPerformanceResourcePatch<T extends PerformanceResourceParamsLike>(
  current: T,
  kind: Live2DPerformanceKind,
  key: string,
  options?: { readonly keepMotionPlaceholder?: boolean },
): Record<string, unknown> {
  if (kind === 'motion') {
    if (key) {
      return { motion: buildResourceMotionValue(current.motion, key) };
    }
    const hasOtherPerformance = current.expression !== undefined
      || current.lookAt !== undefined
      || current.blink !== undefined;
    return {
      motion: options?.keepMotionPlaceholder || !hasOtherPerformance ? '' : undefined,
    };
  }
  if (key) {
    return { expression: key };
  }
  const hasOtherPerformance = current.motion !== undefined
    || current.lookAt !== undefined
    || current.blink !== undefined;
  return {
    expression: undefined,
    ...(!hasOtherPerformance ? { motion: '' } : {}),
  };
}

interface Live2DResourceSelectProps extends Omit<SearchableSelectProps, 'onPreview' | 'options' | 'loading'> {
  charId?: string;
  character?: { id?: string; name?: string; model?: string };
  modelPath?: string;
  kind: Live2DPerformanceKind;
  performanceCatalog: InspectorPerformanceCatalog;
}

interface PickerPosition {
  left: number;
  width: number;
  maxHeight: number;
  placement: 'above' | 'below';
  top?: number;
  bottom?: number;
}

const PICKER_GAP = 4;
const VIEWPORT_PADDING = 8;
const MIN_PICKER_WIDTH = 420;
const MAX_PICKER_WIDTH = 440;
const PREFERRED_PICKER_HEIGHT = 520;
const MIN_BELOW_HEIGHT = 280;
const GENERIC_MODEL_FILE_RE = /^model(?:\d*|\.model\d*)?\.json$/i;
const MODEL_FILE_SUFFIX_RE = /(?:\.model\d*)?\.json$|\.wmdl$/i;
const GENERIC_DIR_NAMES = new Set([
  'figure', 'figures', 'model', 'models', 'live2d',
  'assets', 'asset', 'resources', 'resource', 'characters', 'character',
]);

function formatModelSummary(model: string, characterName?: string): string {
  const normalized = model.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return '未配置模型';
  const rawSegments = normalized.split('/').filter(Boolean);
  const segments = rawSegments[0] === '@mount' ? rawSegments.slice(2) : rawSegments;
  if (segments.length === 0) return '未配置模型';

  const last = segments[segments.length - 1];
  const meaningful = GENERIC_MODEL_FILE_RE.test(last)
    ? segments.slice(0, -1)
    : [...segments.slice(0, -1), last.replace(MODEL_FILE_SUFFIX_RE, '') || last];

  const picked: string[] = [];
  for (let i = meaningful.length - 1; i >= 0 && picked.length < 2; i -= 1) {
    const seg = meaningful[i];
    if (seg.startsWith('@mount') || GENERIC_DIR_NAMES.has(seg.toLowerCase())) break;
    picked.unshift(seg);
  }
  if (picked.length === 1 && characterName && picked[0].toLowerCase() === characterName.trim().toLowerCase()) {
    return '';
  }
  return picked.join(' / ');
}

export function Live2DResourceSelect({ charId, character, modelPath, kind, performanceCatalog, ...props }: Live2DResourceSelectProps) {
  const performancePackages = useOptionalApp()?.services?.performancePackages;
  const model = modelPath || character?.model || '';
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<{
    item: PerformanceItem;
    play: boolean;
    showDetails: boolean;
    trigger: PerformancePreviewTrigger;
    id: number;
  } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const attempt = useRef(0);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const id = useId();
  const [position, setPosition] = useState<PickerPosition | null>(null);

  const close = () => {
    attempt.current++;
    setOpen(false);
    setPosition(null);
    setPreviewOpen(false);
    setPending(false);
    props.onOpenChange?.(false);
  };
  useOutsidePointerDown(anchorRef, close, [overlayRef, panelRef, ...(props.additionalInsideRefs ?? [])]);

  useEffect(() => {
    attempt.current++;
    setPreview(null);
    setPreviewOpen(false);
    setPending(false);
    setError('');
    return () => { attempt.current++; };
  }, [model, kind, charId]);

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const width = Math.min(Math.max(rect.width, MIN_PICKER_WIDTH), MAX_PICKER_WIDTH, Math.max(0, viewportWidth - VIEWPORT_PADDING * 2));
      const spaceBelow = Math.max(0, viewportHeight - rect.bottom - PICKER_GAP - VIEWPORT_PADDING);
      const spaceAbove = Math.max(0, rect.top - PICKER_GAP - VIEWPORT_PADDING);
      const placement: 'above' | 'below' = spaceBelow < MIN_BELOW_HEIGHT && spaceAbove > spaceBelow ? 'above' : 'below';
      const maxHeight = Math.max(200, Math.min(PREFERRED_PICKER_HEIGHT, placement === 'below' ? spaceBelow : spaceAbove));
      const left = Math.max(VIEWPORT_PADDING, Math.min(rect.right - width, viewportWidth - width - VIEWPORT_PADDING));
      const next: PickerPosition = {
        width,
        left,
        maxHeight,
        placement,
        ...(placement === 'below'
          ? { top: rect.bottom + PICKER_GAP }
          : { bottom: viewportHeight - rect.top + PICKER_GAP }),
      };
      setPosition(current => current
        && current.width === next.width
        && current.left === next.left
        && current.top === next.top
        && current.bottom === next.bottom
        && current.maxHeight === next.maxHeight
        && current.placement === next.placement
        ? current
        : next);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && !event.target.contains(anchorRef.current)) return;
      update();
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', onScroll, true);
    overlayRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  const hints = resolveCharacterModelHints(charId, character, model);
  const items = useMemo(
    () => (performanceCatalog.snapshot
      ? performanceItems(
        performanceCatalog.snapshot,
        model,
        hints.preferredGroup,
        false,
        character?.name,
        performanceCatalog.packageNames,
      ).filter(item => item.kind === kind && !item.browseOnly)
      : []),
    [performanceCatalog.snapshot, performanceCatalog.packageNames, model, hints.preferredGroup, kind, character?.name],
  );

  const closePreview = () => {
    setPreviewOpen(false);
    if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
  };

  const choose = async (item: PerformanceItem) => {
    const request = ++attempt.current;
    setPending(true);
    setError('');
    try {
      const result = await performanceCatalog.select(kind, item.key);
      if (request !== attempt.current) return;
      if (!result.ok) {
        setError(`这个${kind === 'motion' ? '动作' : '表情'}已不可用，请关闭后重选，或在顶部「Live2D 动作」里检查。`);
        return;
      }
      onChangeRef.current(result.kind === 'motion' ? result.value.key : result.value);
      close();
      triggerRef.current?.focus();
    } catch (cause) {
      if (request === attempt.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request === attempt.current) setPending(false);
    }
  };

  const bindModelOwner = model && performancePackages?.bindModelOwner
    ? async (owner: string) => {
      setError('');
      try {
        await performancePackages.bindModelOwner(model, owner);
        performanceCatalog.refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
    : undefined;

  const displayLabel = props.triggerLabel || formatPerformanceTriggerLabel(props.value, items) || props.placeholder || '选择资源';
  const isPlaceholder = !props.triggerLabel && !props.value;
  const modelLabel = formatModelSummary(model, character?.name || charId);
  const boundModelOwner = model ? performanceCatalog.snapshot?.modelOwners?.[model] : undefined;

  return (
    <div ref={anchorRef} className="live2d-resource-select">
      {props.label && <label id={`${id}-label`} className="inspector-label">{props.label}</label>}
      <div className="performance-picker__field">
        <button
          ref={triggerRef}
          type="button"
          className="form-select performance-picker__trigger"
          data-open={open || undefined}
          data-placeholder={isPlaceholder || undefined}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-haspopup="dialog"
          aria-labelledby={props.label ? `${id}-label` : undefined}
          data-testid={props.dataTestId}
          title={props.value || undefined}
          onClick={() => {
            if (open) close();
            else {
              setOpen(true);
              setError('');
              performanceCatalog.refresh();
              props.onOpenChange?.(true);
            }
          }}
        >
          <span className="form-select__value">{displayLabel}</span>
          <IconChevronDown className="form-select__chevron" width={14} height={14} aria-hidden="true" />
        </button>
        {props.clearable && props.value && (
          <button
            type="button"
            className="btn btn--icon performance-picker__clear"
            aria-label={`清除${props.label || '选择'}`}
            title={`清除${props.label || '选择'}`}
            onClick={() => { close(); props.onChange(''); }}
          >
            <IconX width={13} height={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {open && createPortal(
        <div
          ref={element => { overlayRef.current = element; props.onOverlayElementChange?.(element); }}
          id={id}
          role="dialog"
          aria-label={kind === 'motion' ? '选择动作' : '选择表情'}
          className="performance-picker"
          data-placement={position?.placement ?? 'below'}
          style={position
            ? { position: 'fixed', left: position.left, width: position.width, maxHeight: position.maxHeight, top: position.top, bottom: position.bottom }
            : { position: 'fixed', visibility: 'hidden' }}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
              event.stopPropagation();
              close();
              triggerRef.current?.focus();
            }
          }}
        >
          <header className="performance-picker__header">
            <div className="performance-picker__title-group">
              <strong
                className="performance-picker__title"
                title={`当前模型：${model || '未配置'}`}
              >
                {character?.name || charId || '角色'} · {kind === 'motion' ? '动作' : '表情'}
              </strong>
              {modelLabel && (
                <span
                  className="performance-picker__model"
                  title={`当前模型：${model || '未配置'}`}
                >
                  {modelLabel}
                </span>
              )}
            </div>
            <div className="performance-picker__header-actions">
              {props.clearable && props.value && (
                <button type="button" className="performance-picker__ghost-btn" onClick={() => { props.onChange(''); close(); }}>
                  {props.clearLabel || '清除'}
                </button>
              )}
              <button
                className="performance-picker__ghost-btn"
                type="button"
                onClick={() => {
                  close();
                  void eventBus.emit('ui:openPerformanceWorkbench', {
                    ...(charId ? { characterId: charId } : {}),
                    ...(character?.name ? { characterName: character.name } : {}),
                    ...(model ? { modelPath: model } : {}),
                    kind,
                    ...(props.value ? { key: props.value } : {}),
                  });
                }}
              >
                编辑动作包
              </button>
            </div>
          </header>
          {performanceCatalog.loading ? (
            <div className="performance-picker__loading" role="status">
              <span className="spinner-mini" aria-hidden="true" />
              <span>正在读取资源…</span>
            </div>
          ) : (
            <div className="performance-picker__body" aria-busy={pending || undefined} data-pending={pending || undefined}>
              <PerformanceBrowser
                kind={kind}
                items={items}
                value={props.value}
                disabled={pending}
                boundModelOwner={boundModelOwner}
                onBindModelOwner={bindModelOwner}
                onSelect={item => void choose(item)}
                onPreview={model ? (item, trigger = 'explicit') => {
                  setPreviewOpen(true);
                  setPreview(previous => ({
                    item,
                    play: true,
                    showDetails: false,
                    trigger,
                    id: (previous?.id ?? 0) + 1,
                  }));
                } : undefined}
                onDetails={item => {
                  setPreviewOpen(true);
                  setPreview(previous => ({
                    item,
                    play: false,
                    showDetails: true,
                    trigger: 'explicit',
                    id: (previous?.id ?? 0) + 1,
                  }));
                }}
              />
            </div>
          )}
          {error && <p className="performance-picker__alert" role="alert">{error}</p>}
          {performanceCatalog.snapshot?.status === 'failed' && (
            <p className="performance-picker__alert" role="alert">读取模型失败，请在「角色管理」里检查模型路径。</p>
          )}
        </div>,
        document.body,
      )}
      {preview && (
        <PerformancePreviewHost
          detailsInOverlay
          item={preview.item}
          playbackId={preview.id}
          characterName={character?.name}
          play={preview.play}
          showDetails={preview.showDetails}
          debounceMs={preview.trigger === 'hover' ? 260 : 0}
          open={previewOpen}
          anchorRef={anchorRef}
          overlayRef={overlayRef}
          panelRef={panelRef}
          onClose={closePreview}
          onExited={() => { if (!previewOpen) setPreview(null); }}
        />
      )}
    </div>
  );
}
