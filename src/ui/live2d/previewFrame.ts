import 'pixi.js/unsafe-eval';
import { Live2DPerformancePreview } from '../../engine/Live2DPerformancePreview';
import { initLive2DRuntimeAvailability } from '../../engine/Live2DRuntimeAvailability';
import { isPreviewCommand, type PreviewResponse } from './previewProtocol';
import './previewFrame.css';

initLive2DRuntimeAvailability();
let preview: Live2DPerformancePreview | null = null;
let modelUrl = '';
let activeRequestId = 0;
const reply = (message: PreviewResponse) => window.parent.postMessage(message, '*');

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (event.source !== window.parent || !isPreviewCommand(event.data)) return;
  const request = event.data;
  if (request.type === 'live2d-preview:pause') {
    preview?.setPaused(request.paused);
    return;
  }
  activeRequestId = request.requestId;
  if (!preview || modelUrl !== request.modelUrl) {
    preview?.dispose();
    modelUrl = request.modelUrl;
    preview = new Live2DPerformancePreview(document.body, modelUrl, progress => {
      if (activeRequestId) {
        reply({ type: 'live2d-preview:progress', requestId: activeRequestId, ...progress });
      }
    });
  }
  const instance = preview;
  void instance.play(request.kind, request.key, request.resource, request.durationSeconds).then(
    compatibility => reply({
      type: 'live2d-preview:played',
      requestId: request.requestId,
      compatibility,
      durationSeconds: instance.getPlaybackProgress().durationSeconds,
    }),
    (error: unknown) => reply({ type: 'live2d-preview:error', requestId: request.requestId,
      message: error instanceof Error ? error.message : '预览失败，请重试。' }),
  );
});
window.addEventListener('pagehide', () => preview?.dispose(), { once: true });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') reply({ type: 'live2d-preview:close' });
});
reply({ type: 'live2d-preview:ready' });
