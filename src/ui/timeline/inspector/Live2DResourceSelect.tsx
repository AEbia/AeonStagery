import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SearchableSelect, type SearchableSelectProps } from '../../SearchableSelect';
import { Live2DResourcePreview } from '../../live2d/Live2DResourcePreview';
import type { Live2DPerformanceKind } from '../../../engine/runtime/Live2DRuntimeContracts';
import type { InspectorPerformanceCatalog } from './useModelData';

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
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const selectionAttempt = useRef(0);
  const invalidateSelection = useCallback(() => { selectionAttempt.current++; }, []);
  const [preview, setPreview] = useState<{ key: string; modelPath: string; playbackId: number } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const setOverlayElement = useCallback((element: HTMLDivElement | null) => {
    overlayRef.current = element;
  }, []);
  const previewModelPath = modelPath || character?.model;
  useEffect(() => {
    setPreview(null); setPreviewOpen(false); setSelectionError(null);
    invalidateSelection();
    return invalidateSelection;
  }, [previewModelPath, kind, charId, invalidateSelection]);
  const closePreview = () => {
    setPreviewOpen(false);
    if (previewRef.current?.contains(document.activeElement)) {
      pickerRef.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus({ preventScroll: true });
    }
  };
  const hints = resolveCharacterModelHints(charId, character, modelPath);
  const { snapshot, loading, refresh, select } = performanceCatalog;
  const options = useMemo(() => (snapshot?.entries ?? []).filter(entry => entry.identity.kind === kind && entry.status === 'selectable').map(entry => ({
    value: entry.identity.key, label: entry.identity.key, primaryGroup: '模型资源', preserveLabel: true,
    description: [
      ...entry.annotations.filter(annotation => annotation.annotationId || annotation.characterId === charId).flatMap(annotation => annotation.description ? [annotation.description] : []),
      `模型：${entry.identity.model}`,
    ].join(' · '),
  })), [snapshot, kind, charId]);
  const statusText = loading ? '正在读取模型资源…' : !snapshot ? '资源读取服务不可用。' : snapshot.status === 'failed'
    ? '模型资源读取失败。修复文件后重试。' : snapshot.status === 'unconfigured' ? '角色未配置模型。'
      : snapshot.status === 'target-mismatch' ? '当前位置未绑定有效角色。'
        : snapshot.entries.some(entry => entry.identity.kind === kind && entry.status === 'unsupported') && !options.length
          ? '当前创作链路不支持选择此模型成员的资源。' : !options.length ? '模型已读取，未声明此类资源。' : null;
  return (
    <div ref={pickerRef} className="live2d-resource-select">
      <SearchableSelect
        {...props}
        {...hints}
        options={options}
        loading={loading}
        header={character ? `角色: ${character.name || character.id}` : undefined}
        footer={<>
          {(statusText || selectionError) && <div role="status">{selectionError || statusText}</div>}
          {snapshot?.diagnostics.filter(diagnostic => diagnostic.characterId === charId).map((diagnostic, index) => <div key={index}>{diagnostic.message}</div>)}
          <button type="button" className="btn" disabled={loading} onClick={() => { setSelectionError(null); refresh(); }}>重新读取资源</button>
        </>}
        onOverlayElementChange={setOverlayElement}
        additionalInsideRefs={[...(props.additionalInsideRefs ?? []), previewRef]}
        onOpenChange={(open) => {
          if (!open) closePreview();
          else { setSelectionError(null); refresh(); }
          props.onOpenChange?.(open);
        }}
        onChange={(value) => {
          const attempt = ++selectionAttempt.current;
          closePreview();
          if (!value) { props.onChange(value); return; }
          void select(kind, value).then(result => {
            if (attempt !== selectionAttempt.current) return;
            if (result.ok) {
              setSelectionError(null);
              onChangeRef.current(result.kind === 'motion' ? result.value.key : result.value);
            } else {
              const messages = { failed: '模型资源读取失败，请重新读取后选择。', unconfigured: '角色未配置模型。',
                'target-mismatch': '角色或模型已变更，请重新选择。', unsupported: '当前创作链路不支持选择此资源。',
                'resource-not-found': '模型中已没有此资源，请重新读取后选择。' };
              setSelectionError(messages[result.reason]);
            }
          });
        }}
        onPreview={previewModelPath ? (key) => {
          setPreviewOpen(true);
          setPreview((previous) => ({
            key, modelPath: previewModelPath, playbackId: (previous?.playbackId ?? 0) + 1,
          }));
        } : undefined}
      />
      {selectionError && <div role="alert">{selectionError}</div>}
      {preview && preview.modelPath === previewModelPath && <Live2DResourcePreview
        key={preview.modelPath} modelPath={preview.modelPath} kind={kind} resourceKey={preview.key} playbackId={preview.playbackId}
        anchorRef={pickerRef} overlayRef={overlayRef} panelRef={previewRef} open={previewOpen}
        characterName={character?.name || charId} onClose={closePreview} onExited={() => setPreview(null)}
      />}
    </div>
  );
}
