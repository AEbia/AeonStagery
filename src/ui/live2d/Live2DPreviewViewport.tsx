import { useEffect, useRef, useState } from 'react';
import type { Live2DPerformanceKind, Live2DPerformanceResource } from '../../engine/runtime/Live2DRuntimeContracts';
import { useOptionalApp } from '../context/AppContext';
import { IconPause, IconPlay, IconRefresh } from '../icons';
import { isPreviewResponse, type PreviewPauseRequest, type PreviewRequest } from './previewProtocol';
import { resolveLocalModelReadPath } from '../../services/io/localModelReadPath';
import './resourcePreview.css';
import './resources/live2dPreviewControls.css';

export interface Live2DPreviewViewportProps {
  modelPath: string;
  kind: Live2DPerformanceKind;
  resourceKey: string;
  resourceName?: string;
  resource?: Live2DPerformanceResource;
  durationSeconds?: number;
  playbackId: number;
  open?: boolean;
  onClose?: () => void;
}

function formatSeconds(seconds: number): string {
  return `${Math.max(0, seconds).toFixed(1)}s`;
}

/** An isolated runtime shared by the library and Inspector's floating shell. */
export function Live2DPreviewViewport({ modelPath, kind, resourceKey, resourceName, resource, durationSeconds, playbackId, open = true, onClose }: Live2DPreviewViewportProps) {
  const app = useOptionalApp();
  const projectResources = app?.services?.projectResources;
  const fileAccess = app?.services?.fileAccess;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const requestId = useRef(0);
  const [modelUrl, setModelUrl] = useState('');
  const [ready, setReady] = useState(false);
  const [replay, setReplay] = useState(0);
  const [frameVersion, setFrameVersion] = useState(0);
  const [status, setStatus] = useState<'loading' | 'playing' | 'error'>('loading');
  const [error, setError] = useState('');
  const [compatibility, setCompatibility] = useState('');
  const [paused, setPaused] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [totalSeconds, setTotalSeconds] = useState<number | undefined>(durationSeconds);
  useEffect(() => {
    let cancelled = false;
    const resolve = async () => {
      const path = await resolveLocalModelReadPath(modelPath, fileAccess, projectResources);
      return path.startsWith('asset://') ? path : encodeURI(`asset://localhost/${path.replace(/\\/g, '/')}`);
    };
    void resolve().then((url) => { if (!cancelled) setModelUrl(url); }, (cause: unknown) => {
      if (cancelled) return;
      setError(resourceName ? '读取不到模型文件，请检查路径是否正确。' : cause instanceof Error ? cause.message : '读取不到模型文件，请检查路径是否正确。');
      setStatus('error');
    });
    return () => { cancelled = true; };
  }, [modelPath, projectResources, fileAccess, frameVersion, resourceName]);

  useEffect(() => {
    if (!open) return;
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== frameRef.current?.contentWindow || !isPreviewResponse(event.data)) return;
      const message = event.data;
      if (message.type === 'live2d-preview:ready') { setReady(true); return; }
      if (message.type === 'live2d-preview:close') { onClose?.(); return; }
      if (message.requestId !== requestId.current) return;
      if (message.type === 'live2d-preview:error') {
        setError(resourceName ? (kind === 'motion' ? '当前模型无法播放这个动作，请换个预览模型或重试。' : '当前模型无法应用这个表情，请换个预览模型或重试。') : message.message);
        setStatus('error');
      } else if (message.type === 'live2d-preview:progress') {
        setElapsedSeconds(message.elapsedSeconds);
        setPaused(message.paused);
        if (message.durationSeconds !== undefined) setTotalSeconds(message.durationSeconds);
      } else {
        setStatus('playing');
        setPaused(false);
        if (message.durationSeconds !== undefined) setTotalSeconds(message.durationSeconds);
        setCompatibility(message.compatibility?.missingParameterIds.length ? resourceName ? (kind === 'motion' ? '模型缺少部分参数，已播放兼容部分。' : '模型缺少部分参数，已应用兼容部分。') : `模型缺少参数：${message.compatibility.missingParameterIds.join('、')}` : '');
      }
    };
    window.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
    };
  }, [open, onClose, resourceName, kind]);

  useEffect(() => {
    if (!open || !ready || !modelUrl) return;
    const request: PreviewRequest = {
      type: 'live2d-preview:play', requestId: ++requestId.current, modelUrl, kind, key: resourceKey,
      ...(resource ? { resource } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    };
    setStatus('loading'); setCompatibility(''); setError(''); setPaused(false); setElapsedSeconds(0); setTotalSeconds(durationSeconds);
    frameRef.current?.contentWindow?.postMessage(request, '*');
  }, [open, ready, modelUrl, kind, resourceKey, resource, durationSeconds, playbackId, replay]);

  const togglePause = () => {
    const next = !paused;
    setPaused(next);
    const request: PreviewPauseRequest = { type: 'live2d-preview:pause', paused: next };
    frameRef.current?.contentWindow?.postMessage(request, '*');
  };

  const title = kind === 'motion' ? '动作预览' : '表情预览';
  const frameUrl = new URL('live2d-preview.html', window.location.href);
  if (window.aeonStageryAPI) frameUrl.searchParams.set('runtimeHost', 'desktop');
  const durationText = kind === 'motion' && status === 'playing'
    ? totalSeconds !== undefined
      ? `${formatSeconds(elapsedSeconds)} / ${formatSeconds(totalSeconds)}`
      : elapsedSeconds > 0 ? formatSeconds(elapsedSeconds) : ''
    : '';
  return <div className="live2d-preview-viewport">
      <div className="live2d-resource-preview__viewport" aria-busy={status === 'loading'}>
        {modelUrl && <iframe key={frameVersion} ref={frameRef} src={frameUrl.href}
          title={`${title}模型`} onLoad={() => setReady(true)} />}
        {status === 'loading' && <div className="live2d-resource-preview__status" role="status">正在加载预览…</div>}
        {status === 'error' && <div className="live2d-resource-preview__status" role="alert">{error}</div>}
      </div>
      {compatibility && <p role="status">{compatibility}</p>}
      <footer className="live2d-resource-preview__footer">
        <span title={resourceName ?? resourceKey}>{resourceName ?? resourceKey}</span>
        <div className="live2d-resource-preview__controls">
          {durationText && <span className="live2d-resource-preview__time">{durationText}</span>}
          {kind === 'motion' && status === 'playing' && (
            <button
              type="button"
              className="btn btn--icon live2d-resource-preview__pause"
              aria-label={paused ? '继续播放' : '暂停'}
              title={paused ? '继续播放' : '暂停'}
              disabled={!open}
              onClick={togglePause}
            >
              {paused ? <IconPlay width={12} height={12} /> : <IconPause width={12} height={12} />}
            </button>
          )}
          <button type="button" className="btn" onClick={() => {
            if (status === 'error') {
              setReady(false);
              setModelUrl('');
              setStatus('loading');
              setFrameVersion((value) => value + 1);
            } else setReplay((value) => value + 1);
          }} disabled={!open || status === 'loading'}>
            <IconRefresh width={12} height={12} />{status === 'error' ? '重试' : '重播'}
          </button>
        </div>
      </footer>
  </div>;
}
