import { useEffect, useMemo, useRef, useState } from 'react';
import { useOptionalApp } from '../../context/AppContext';
import { FormSelect } from '../../FormSelect';
import { Live2DPreviewViewport } from '../Live2DPreviewViewport';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { resolvePerformancePreview } from '../resolvePerformancePreview';
import '../performancePreview.css';

type ResolvedPreview = Awaited<ReturnType<typeof resolvePerformancePreview>>;

const PREVIEW_DEBOUNCE_MS = 150;

/** Keeps the isolated preview runtime outside resource and authoring panel lifecycles. */
export function PerformanceResourcePreview({
  item,
  playbackId,
  actor,
  fallbackModel = '',
  onActorChange,
  modelOptions = [],
  onClose,
  embedded = false,
}: {
  item: PerformanceItem;
  playbackId: number;
  actor: string;
  fallbackModel?: string;
  onActorChange: (model: string) => void;
  modelOptions?: readonly { value: string; label: string; title?: string }[];
  onClose?: () => void;
  embedded?: boolean;
}) {
  const app = useOptionalApp();
  const { fileAccess, projectResources, performancePackages, resourceAuthoring } = app?.services ?? {};
  const services = useMemo(() => ({ fileAccess, projectResources, performancePackages, resourceAuthoring }),
    [fileAccess, projectResources, performancePackages, resourceAuthoring]);
  const [modelError, setModelError] = useState('');
  const model = actor || item.model || fallbackModel || modelOptions[0]?.value || '';
  const identity = JSON.stringify([model, item.id, item.kind, item.key, item.namespace, item.sourceKey, item.packageEntry?.reference, item.external?.identity.reference, item.declaration?.file?.reference]);
  const itemRef = useRef(item);
  itemRef.current = item;
  const lastPlaybackId = useRef(playbackId);
  const [resolved, setResolved] = useState<{ identity: string; model: string; result: ResolvedPreview } | null>(null);
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;
  const [failure, setFailure] = useState<{ identity: string; message: string } | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const selected = itemRef.current;
    const explicitReplay = playbackId !== lastPlaybackId.current;
    lastPlaybackId.current = playbackId;
    if (!model) return;
    let cancelled = false;
    setFailure(null);
    const shouldDebounce = !explicitReplay && resolvedRef.current !== null && resolvedRef.current.model === model && retry === 0;
    const runResolve = () => {
      void resolvePerformancePreview(selected, services, false, model !== selected.model).then(result => {
        if (!cancelled) setResolved({ identity, model, result });
      }, () => {
        if (!cancelled) setFailure({ identity, message: `这个${selected.kind === 'motion' ? '动作' : '表情'}暂时无法预览，请检查文件或换一个预览模型。` });
      });
    };
    if (!shouldDebounce) {
      runResolve();
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(runResolve, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [identity, model, services, retry, playbackId]);

  const browseModel = () => {
    setModelError('');
    void window.aeonStageryAPI?.dialog.showOpen({ title: '选择 Live2D 预览模型', properties: ['openFile'], filters: [{ name: 'Live2D 模型', extensions: ['json', 'wmdl'] }] })
      .then(result => { const path = result.filePaths?.[0]; if (!result.canceled && path) onActorChange(path); })
      .catch(() => setModelError('打不开这个模型文件，请重新选择。'));
  };

  const current = resolved?.identity === identity;
  const error = failure?.identity === identity ? failure.message : '';
  const durationSeconds = item.packageEntry?.file.durationSeconds;
  return <section className={`performance-preview${embedded ? ' performance-preview--embedded' : ''}`} aria-label="效果预览">
    {!embedded && <header className="performance-preview__heading">
      <h2>效果预览</h2>
      <span>{item.kind === 'motion' ? '动作' : '表情'}</span>
    </header>}
    <div className="performance-preview__model">
      <label>预览模型<FormSelect aria-label="预览模型" value={model} placeholder="选择用来预览的模型"
        options={[...modelOptions, ...(model && !modelOptions.some(option => option.value === model) ? [{ value: model, label: leafName(model), title: model }] : []), { value: '__browse__', label: '选择其他模型…' }]}
        onChange={value => {
          setModelError('');
          if (value !== '__browse__') { onActorChange(value); return; }
          browseModel();
        }} /></label>
      {modelError && <p role="alert">{modelError}</p>}
    </div>
    <div className="performance-preview__canvas">
      {!model ? <div className="performance-preview__empty">
        <p>选择一个 Live2D 模型即可在此预览效果。</p>
        <button className="btn" type="button" onClick={browseModel}>选择预览模型…</button>
      </div>
        : error ? <div className="performance-preview__empty" role="alert"><p>{error}</p><button className="btn" type="button" onClick={() => setRetry(value => value + 1)}>重试</button></div>
          : resolved && resolved.model === model ? <Live2DPreviewViewport key={model}
            modelPath={model} kind={item.kind} resourceKey={resolved.result.key} resource={resolved.result.resource}
            resourceName={item.name} durationSeconds={durationSeconds} playbackId={playbackId} open={current} onClose={onClose} />
            : <p className="performance-preview__empty" role="status">正在加载预览…</p>}
    </div>
    {!embedded && <footer className="performance-preview__caption">
      <strong title={item.name}>{item.name}</strong>
      <span title={item.sourceKey}>{item.sourceKey ?? item.key}</span>
    </footer>}
  </section>;
}
