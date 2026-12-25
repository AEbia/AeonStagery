import { createPortal } from 'react-dom';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useOptionalApp } from '../context/AppContext';
import { Live2DResourcePreview } from './Live2DResourcePreview';
import { resolvePerformancePreview } from './resolvePerformancePreview';
import type { PerformanceItem } from './performanceBrowserModel';

type Resolved = Awaited<ReturnType<typeof resolvePerformancePreview>>;
export function PerformancePreviewHost({ item, playbackId, anchorRef, overlayRef, panelRef, onClose, onExited = onClose, open = true, play = true, detailsInOverlay = false }: {
  item: PerformanceItem; playbackId: number; anchorRef: RefObject<HTMLElement>; overlayRef: RefObject<HTMLElement>;
  panelRef: RefObject<HTMLElement>; onClose: () => void; onExited?: () => void; open?: boolean; play?: boolean; detailsInOverlay?: boolean;
}) {
  const appServices = useOptionalApp()?.services;
  const { fileAccess, projectResources, performancePackages, resourceAuthoring } = appServices ?? {};
  const services = useMemo(() => ({ fileAccess, projectResources, performancePackages, resourceAuthoring }), [fileAccess, projectResources, performancePackages, resourceAuthoring]);
  const [resolved, setResolved] = useState<{ data: Resolved; item: PerformanceItem; playbackId: number } | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    const attempt = ++generation.current;
    if (!open) return;
    setError('');
    // Delay hover requests so moving across several rows reads only the final file.
    const timer = setTimeout(() => {
      if (!services.fileAccess) { setResolved({ data: { key: item.key }, item, playbackId }); return; }
      void resolvePerformancePreview(item, services).then(result => {
        if (generation.current === attempt) setResolved({ data: result, item, playbackId });
      }, cause => { if (generation.current === attempt) setError(cause instanceof Error ? cause.message : String(cause)); });
    }, 160);
    return () => { clearTimeout(timer); generation.current++; };
  }, [item, services, playbackId, open]);
  const current = resolved?.item === item && resolved.playbackId === playbackId;
  const metadata = current ? resolved.data.metadata : undefined;
  const details = open && <div className="performance-file-info" role={error ? 'alert' : 'status'}>
      <div className="performance-file-info__header">
        <strong className="performance-file-info__name" title={item.name}>{item.name}</strong>
        <button className="performance-picker__ghost-btn" type="button" onClick={onClose}>关闭{play ? '预览' : '信息'}</button>
      </div>
      {error ? <p className="performance-file-info__error">{error}</p> : !current ? <p className="performance-file-info__meta">正在读取文件信息…</p> : metadata && <>
        <p className="performance-file-info__meta">
          {metadata.durationSeconds !== undefined ? `${metadata.durationSeconds.toFixed(2)} 秒 · ` : ''}{metadata.parameterIds.length} 个参数 · 淡入 {metadata.fadeInSeconds === undefined ? '默认' : `${metadata.fadeInSeconds} 秒`} · 淡出 {metadata.fadeOutSeconds === undefined ? '默认' : `${metadata.fadeOutSeconds} 秒`}
        </p>
        <details className="performance-file-info__details">
          <summary>参数与路径</summary>
          <p>{metadata.parameterIds.join('、') || '没有参数'}</p>
          <p className="performance-file-info__path">{metadata.source.reference}</p>
        </details>
      </>}
    </div>;
  return <>
    {detailsInOverlay ? overlayRef.current && createPortal(details, overlayRef.current) : details}
    {play && resolved && !error && <Live2DResourcePreview key={resolved.item.model} modelPath={resolved.item.model} kind={resolved.item.kind} resourceKey={resolved.data.key} resource={resolved.data.resource}
      playbackId={resolved.playbackId} anchorRef={anchorRef} overlayRef={overlayRef} panelRef={panelRef} open={open} onClose={onClose} onExited={onExited} />}
  </>;
}
