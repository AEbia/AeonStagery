import { app, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  APP_CONTROL_BRIDGE_FILENAME,
  type AppControlAction,
  type AppControlIpcRequest,
  type AppControlIpcResponse,
  type AppControlStatusResult,
  type CliProfileLoadResult,
  type CliProfileSyncOptions,
} from '../../src/api/types/app-control';
import { MOUNT_ID_PATTERN, type ExternalLibraryMount } from '../../src/api/types/project';
import {
  AppControlBridgeServer,
  readCliProfileFile,
  syncCliProfileFile,
  type AppControlDispatchResult,
} from '../appControlBridge';
import { createWindowSenderGuards, type IpcWindowContext } from './windows';

function timeoutMs(action: AppControlAction): number {
  if (action === 'render') return 2 * 60 * 60_000;
  if (action === 'snapshot') return 10 * 60_000;
  return 60_000;
}

function isExternalLibraryMount(value: unknown): value is ExternalLibraryMount {
  return typeof value === 'object' && value !== null
    && 'id' in value && typeof value.id === 'string' && MOUNT_ID_PATTERN.test(value.id)
    && 'path' in value && typeof value.path === 'string' && value.path.trim().length > 0;
}

function parseSyncCliProfileOptions(value: unknown): CliProfileSyncOptions | null {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.replace !== undefined && typeof candidate.replace !== 'boolean') return null;
  if (!candidate.replace) return {};
  if (!Array.isArray(candidate.baseline) || !candidate.baseline.every(isExternalLibraryMount)) return null;
  return { replace: true, baseline: candidate.baseline };
}

export function registerAppControlHandlers(windows: IpcWindowContext, headless: boolean) {
  const { isMainWindowFrameSender } = createWindowSenderGuards(windows);
  const pending = new Map<string, (result: AppControlDispatchResult) => void>();
  let rendererReady = false;
  let server: AppControlBridgeServer | undefined;
  let profileWriteQueue: Promise<unknown> = Promise.resolve();

  ipcMain.handle('appControl:loadCliProfile', async (event): Promise<CliProfileLoadResult> => {
    if (!isMainWindowFrameSender(event)) {
      return { success: false, exists: false, externalMounts: [], error: 'Unauthorized CLI profile sender.' };
    }
    const explicit = process.env.AEON_CLI_PROFILE?.trim();
    const source = explicit ? { explicitProfile: true } : {};
    const result = await readCliProfileFile(app.getPath('userData'), explicit);
    if (result.status === 'ok') {
      return {
        success: true, exists: true, ...source, externalMounts: result.externalMounts,
        ...(result.deletedMountIds ? { deletedMountIds: result.deletedMountIds } : {}),
      };
    }
    if (result.status === 'missing') {
      return { success: true, exists: false, ...source, externalMounts: [] };
    }
    return { success: false, exists: true, ...source, externalMounts: [], error: result.error };
  });

  ipcMain.handle('appControl:syncCliProfile', async (event, mounts: unknown, rawOptions?: unknown) => {
    if (!isMainWindowFrameSender(event)) {
      return { success: false, error: 'Unauthorized CLI profile sender.' };
    }
    if (!Array.isArray(mounts) || !mounts.every(isExternalLibraryMount)) {
      return { success: false, error: 'Invalid external library mounts.' };
    }
    const options = parseSyncCliProfileOptions(rawOptions);
    if (!options) {
      return { success: false, error: 'Invalid CLI profile sync options.' };
    }
    const operation = profileWriteQueue.then(async () => {
      await syncCliProfileFile(app.getPath('userData'), mounts, options, process.env.AEON_CLI_PROFILE);
      return { success: true as const };
    });
    profileWriteQueue = operation.catch(() => {});
    try {
      return await operation;
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.on('appControl:rendererReady', event => {
    if (isMainWindowFrameSender(event)) rendererReady = true;
  });

  ipcMain.on('appControl:response', (event, response: AppControlIpcResponse) => {
    if (!isMainWindowFrameSender(event) || !response) return;
    pending.get(response.requestId)?.(response);
  });

  function onRendererLost(): void {
    rendererReady = false;
    for (const finish of pending.values()) {
      finish({ ok: false, error: { code: 'renderer_unavailable', message: 'Editor renderer disconnected.' } });
    }
  }

  async function dispatch(action: AppControlAction, payload: unknown): Promise<AppControlDispatchResult> {
    const window = windows.mainWindow;
    if (!rendererReady || !window || window.isDestroyed() || window.webContents.isDestroyed()) {
      if (rendererReady) onRendererLost();
      if (action !== 'status') {
        return { ok: false, error: { code: 'renderer_not_ready', message: 'Editor renderer is not ready.' } };
      }
      const data: AppControlStatusResult = {
        ready: false,
        busy: false,
        activeOperation: null,
        headless,
        projectDir: null,
        projectName: null,
        scenePath: null,
        sceneId: null,
        durationSeconds: null,
        videoFormat: null,
        loadedCharacterIds: [],
        live2dAvailable: null,
      };
      return { ok: true, data };
    }

    const request: AppControlIpcRequest = { requestId: randomUUID(), action, payload };
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        finish({ ok: false, error: { code: 'renderer_timeout', message: `Editor timed out during ${action}.` } });
      }, timeoutMs(action));
      function finish(result: AppControlDispatchResult): void {
        clearTimeout(timer);
        pending.delete(request.requestId);
        if (action === 'status' && result.ok) {
          const status = result.data as AppControlStatusResult;
          resolve({ ok: true, data: { ...status, headless } });
          return;
        }
        resolve(result);
      }
      pending.set(request.requestId, finish);
      try {
        window.webContents.send('appControl:request', request);
      } catch {
        onRendererLost();
      }
    });
  }

  return {
    onRendererLost,
    async onReady() {
      if (process.env.AEON_DISABLE_CONTROL_BRIDGE === '1') return;
      const port = Number(process.env.AEON_CONTROL_PORT);
      server = new AppControlBridgeServer({
        discoveryFilePath: process.env.AEON_CONTROL_BRIDGE_FILE?.trim()
          || path.join(app.getPath('userData'), APP_CONTROL_BRIDGE_FILENAME),
        headless,
        appVersion: app.getVersion(),
        port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined,
        dispatch,
        onQuit: () => app.quit(),
      });
      try {
        await server.start();
      } catch (error) {
        console.error('[AppControl] Failed to start control bridge:', error);
      }
    },
    async beforeQuit() {
      onRendererLost();
      try {
        await server?.stop();
      } catch (error) {
        console.error('[AppControl] Failed to stop control bridge:', error);
      }
    },
  };
}
