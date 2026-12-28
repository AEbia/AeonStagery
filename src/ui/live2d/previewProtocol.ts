import type { Live2DPerformanceKind, Live2DPerformanceResource, PerformanceCompatibility } from '../../engine/runtime/Live2DRuntimeContracts';

export interface PreviewRequest {
  type: 'live2d-preview:play';
  requestId: number;
  modelUrl: string;
  kind: Live2DPerformanceKind;
  key: string;
  resource?: Live2DPerformanceResource;
  durationSeconds?: number;
}

export interface PreviewPauseRequest {
  type: 'live2d-preview:pause';
  paused: boolean;
}

export type PreviewCommand = PreviewRequest | PreviewPauseRequest;

export type PreviewResponse =
  | { type: 'live2d-preview:ready' }
  | { type: 'live2d-preview:close' }
  | { type: 'live2d-preview:played'; requestId: number; compatibility?: PerformanceCompatibility; durationSeconds?: number }
  | { type: 'live2d-preview:progress'; requestId: number; elapsedSeconds: number; durationSeconds?: number; paused: boolean }
  | { type: 'live2d-preview:error'; requestId: number; message: string };

export function isPreviewRequest(value: unknown): value is PreviewRequest {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return message.type === 'live2d-preview:play'
    && typeof message.requestId === 'number'
    && typeof message.modelUrl === 'string'
    && (message.kind === 'motion' || message.kind === 'expression')
    && typeof message.key === 'string'
    && (message.resource === undefined || isPreviewResource(message.resource))
    && (message.durationSeconds === undefined || (typeof message.durationSeconds === 'number' && Number.isFinite(message.durationSeconds)));
}

export function isPreviewCommand(value: unknown): value is PreviewCommand {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  if (message.type === 'live2d-preview:pause') {
    return typeof message.paused === 'boolean';
  }
  return isPreviewRequest(value);
}

export function isPreviewResponse(value: unknown): value is PreviewResponse {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return message.type === 'live2d-preview:ready'
    || message.type === 'live2d-preview:close'
    || (typeof message.requestId === 'number'
      && (message.type === 'live2d-preview:played'
        || (message.type === 'live2d-preview:progress'
          && typeof message.elapsedSeconds === 'number'
          && typeof message.paused === 'boolean')
        || (message.type === 'live2d-preview:error' && typeof message.message === 'string')));
}

function isPreviewResource(value: unknown): value is Live2DPerformanceResource {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (!r.asset || typeof r.asset !== 'object') return false;
  const asset = r.asset as Record<string, unknown>;
  return typeof r.runtimeKey === 'string' && (r.kind === 'motion' || r.kind === 'expression')
    && (r.runtimeFamily === 'cubism2' || r.runtimeFamily === 'cubism3-plus')
    && typeof asset.source === 'string' && typeof asset.runtimeUri === 'string';
}
