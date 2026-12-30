import type { ExportEncodingInfo } from './export';
import type { ExternalLibraryMount } from './project';
import type { ProjectVideoFormat } from './video-format';

export const APP_CONTROL_BRIDGE_FILENAME = 'control-bridge.json';
export const APP_CONTROL_ACTIONS = ['status', 'open', 'reload', 'snapshot', 'render', 'cancel'] as const;
export type AppControlAction = typeof APP_CONTROL_ACTIONS[number];

export interface CliProfileLoadResult {
  readonly success: boolean;
  readonly exists: boolean;
  readonly deletedMountIds?: readonly string[];
  readonly explicitProfile?: boolean;
  readonly externalMounts: ExternalLibraryMount[];
  readonly error?: string;
}

export type CliProfileSyncOptions =
  | { readonly replace?: false }
  // Apply only edits since this renderer's last snapshot to the latest file.
  | { readonly replace: true; readonly baseline: readonly ExternalLibraryMount[] };

export interface AppControlBridgeInfo {
  readonly version: 1;
  readonly pid: number;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly token: string;
  readonly startedAt: string;
  readonly headless: boolean;
  readonly appVersion: string;
}

export interface AppControlStatusResult {
  readonly ready: boolean;
  readonly busy: boolean;
  readonly activeOperation: 'open' | 'reload' | 'snapshot' | 'render' | null;
  readonly headless: boolean;
  readonly projectDir: string | null;
  readonly projectName: string | null;
  readonly scenePath: string | null;
  readonly sceneId: string | null;
  readonly durationSeconds: number | null;
  readonly videoFormat: ProjectVideoFormat | null;
  readonly loadedCharacterIds: readonly string[];
  readonly live2dAvailable: {
    readonly cubism2: boolean;
    readonly cubism3Plus: boolean;
  } | null;
}

export interface AppControlOpenRequest {
  readonly projectDir: string;
  readonly sceneRelPath?: string;
}

export interface AppControlOpenResult extends AppControlReloadResult {
  readonly projectDir: string;
  readonly projectName: string;
}

export interface AppControlReloadRequest {
  readonly sceneRelPath?: string;
}

export interface AppControlReloadResult {
  readonly scenePath: string;
  readonly sceneId: string;
  readonly durationSeconds: number;
  readonly errorCount: number;
  readonly warningCount: number;
}

export interface AppControlSnapshotRequest {
  readonly times: readonly number[];
  readonly outputDir?: string;
  readonly outputPath?: string;
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
  readonly includeSubtitles?: boolean;
}

export interface AppControlSnapshotFrame {
  readonly time: number;
  readonly path: string;
  readonly width: number;
  readonly height: number;
}

export interface AppControlSnapshotResult {
  readonly frames: readonly AppControlSnapshotFrame[];
}

export interface AppControlRenderRequest {
  readonly outputPath: string;
  readonly format?: 'mp4' | 'mov';
  readonly codec?: string;
  readonly fps?: number;
  readonly width?: number;
  readonly height?: number;
  readonly rangeStart?: number;
  readonly rangeEnd?: number;
  readonly includeAudio?: boolean;
  readonly includeSubtitles?: boolean;
  readonly subtitleOnly?: boolean;
  readonly subtitleChroma?: boolean;
  readonly bitrateMbps?: number;
  readonly crf?: number;
  readonly speed?: string;
  readonly encoder?: string;
}

export interface AppControlRenderResult {
  readonly outputPath: string;
  readonly durationSeconds: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly encodingInfo?: ExportEncodingInfo;
  readonly fallbackReason?: string;
}

export interface AppControlCancelResult {
  readonly cancelled: boolean;
  readonly activeOperation: string | null;
}

export interface AppControlError {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type AppControlResponse<T = unknown> =
  | { ok: true; action: AppControlAction; data: T }
  | { ok: false; action?: AppControlAction; error: AppControlError };

export interface AppControlIpcRequest {
  requestId: string;
  action: AppControlAction;
  payload: unknown;
}

export type AppControlIpcResponse =
  | { requestId: string; ok: true; data: unknown }
  | { requestId: string; ok: false; error: AppControlError };
