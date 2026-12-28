import { createPortal } from 'react-dom';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useOptionalApp } from '../context/AppContext';
import { Live2DResourcePreview } from './Live2DResourcePreview';
import { resolvePerformancePreview } from './resolvePerformancePreview';
import type { PerformanceItem } from './performanceBrowserModel';

type Resolved = Awaited<ReturnType<typeof resolvePerformancePreview>>;
const HOVER_PREVIEW_DEBOUNCE_MS = 260;

export function PerformancePreviewHost({
  item,
  playbackId,
  characterName,
  anchorRef,
  overlayRef,
  panelRef,
  onClose,
  onExited = onClose,
  open = true,
  play = true,
  showDetails = !play,
  debounceMs = HOVER_PREVIEW_DEBOUNCE_MS,
  detailsInOverlay = false,
}: {
  item: PerformanceItem;
  playbackId: number;
  characterName?: string;
  anchorRef: RefObject<HTMLElement>;
  overlayRef: RefObject<HTMLElement>;
  panelRef: RefObject<HTMLElement>;
  onClose: () => void;
  onExited?: () => void;
  open?: boolean;
  play?: boolean;
  /** Show technical file metadata only on explicit details click, never mid-hover. */
  showDetails?: boolean;
  debounceMs?: number;
  detailsInOverlay?: boolean;
}) {
  const appServices = useOptionalApp()?.services;
  const { fileAccess, projectResources, performancePackages, resourceAuthoring } = appServices ?? {};
  const services = useMemo(
    () => ({ fileAccess, projectResources, performancePackages, resourceAuthoring }),
    [fileAccess, projectResources, performancePackages, resourceAuthoring],
  );
  const [resolved, setResolved] = useState<{ data: Resolved; item: PerformanceItem; playbackId: number } | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);

  useEffect(() => {
    const attempt = ++generation.current;
    if (!open) return;
    setError('');
    const run = () => {
      if (!services.fileAccess) {
        setResolved({ data: { key: item.key }, item, playbackId });
        return;
      }
      // Hover/play previews without details skip reading full curve JSON metadata when manifest covers it.
      void resolvePerformancePreview(item, services, showDetails).then(
        result => { if (generation.current === attempt) setResolved({ data: result, item, playbackId }); },
        cause => { if (generation.current === attempt) setError(cause instanceof Error ? cause.message : String(cause)); },
      );
    };
    if (debounceMs <= 0) {
      run();
      return () => { generation.current++; };
    }
    // Delay hover requests so moving across several rows reads only the final file.
    const timer = setTimeout(run, debounceMs);
    return () => { clearTimeout(timer); generation.current++; };
  }, [item, services, playbackId, open, showDetails, debounceMs]);

  const current = resolved?.item === item && resolved.playbackId === playbackId;
  const metadata = current ? resolved.data.metadata : undefined;
  const details = open && showDetails ? (
    <div className="performance-file-info" role={error ? 'alert' : 'status'}>
      <div className="performance-file-info__header">
        <strong className="performance-file-info__name" title={item.name}>{item.name}</strong>
        <button className="performance-picker__ghost-btn" type="button" onClick={onClose}>关闭信息</button>
      </div>
      {error ? (
        <p className="performance-file-info__error">{error}</p>
      ) : !current ? (
        <p className="performance-file-info__meta">正在读取文件信息…</p>
      ) : metadata && (
        <>
          <p className="performance-file-info__meta">
            {metadata.durationSeconds !== undefined ? `${metadata.durationSeconds.toFixed(2)} 秒 · ` : ''}
            {metadata.parameterIds.length} 个参数 · 淡入 {metadata.fadeInSeconds === undefined ? '默认' : `${metadata.fadeInSeconds} 秒`} · 淡出 {metadata.fadeOutSeconds === undefined ? '默认' : `${metadata.fadeOutSeconds} 秒`}
          </p>
          <details className="performance-file-info__details">
            <summary>参数与路径</summary>
            <p>{metadata.parameterIds.join('、') || '没有参数'}</p>
            <p className="performance-file-info__path">{metadata.source.reference}</p>
          </details>
        </>
      )}
    </div>
  ) : null;

  return (
    <>
      {details ? (detailsInOverlay ? overlayRef.current && createPortal(details, overlayRef.current) : details) : null}
      {play && resolved && !error && (
        <Live2DResourcePreview
          key={resolved.item.model}
          modelPath={resolved.item.model}
          kind={resolved.item.kind}
          resourceKey={resolved.data.key}
          resource={resolved.data.resource}
          playbackId={resolved.playbackId}
          characterName={characterName}
          anchorRef={anchorRef}
          overlayRef={overlayRef}
          panelRef={panelRef}
          open={open}
          onClose={onClose}
          onExited={onExited}
        />
      )}
    </>
  );
}
