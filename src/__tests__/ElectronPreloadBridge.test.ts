import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AeonStageryElectronAPI } from '../api/types/window';
import type { UpdateStatus } from '../api/types/updater';

const ipc = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn().mockResolvedValue({ success: true }),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.exposeInMainWorld },
  ipcRenderer: ipc,
}));

let bridge: AeonStageryElectronAPI;
beforeAll(async () => {
  await import('../../electron/preload');
  expect(ipc.exposeInMainWorld).toHaveBeenCalledWith('aeonStageryAPI', expect.any(Object));
  bridge = ipc.exposeInMainWorld.mock.calls[0][1] as AeonStageryElectronAPI;
});

describe('Electron preload bridge contracts', () => {
  it('relays control requests without the IPC event and keeps the response correlated', async () => {
    const callback = vi.fn();
    const unsubscribe = bridge.appControl.onRequest(callback);
    const [channel, listener] = ipc.on.mock.calls.at(-1)!;
    expect(channel).toBe('appControl:request');
    bridge.appControl.notifyReady();
    expect(ipc.send).toHaveBeenLastCalledWith('appControl:rendererReady');
    const request = { requestId: 'r1', action: 'cancel', payload: {} };
    listener({ sender: 'private' }, request);
    expect(callback).toHaveBeenCalledExactlyOnceWith(request);
    const response = { requestId: request.requestId, ok: true, data: { cancelled: false } } as const;
    bridge.appControl.sendResponse(response);
    expect(ipc.send).toHaveBeenLastCalledWith('appControl:response', response);
    unsubscribe();
    expect(ipc.removeListener).toHaveBeenCalledWith(channel, listener);

    const mounts = [{ id: 'art', path: '/art' }];
    await bridge.appControl.loadCliProfile();
    expect(ipc.invoke).toHaveBeenLastCalledWith('appControl:loadCliProfile');
    await bridge.appControl.syncCliProfile(mounts);
    expect(ipc.invoke).toHaveBeenLastCalledWith('appControl:syncCliProfile', mounts);
    await bridge.appControl.syncCliProfile([], { replace: true, baseline: [] });
    expect(ipc.invoke).toHaveBeenLastCalledWith('appControl:syncCliProfile', [], { replace: true, baseline: [] });
  });

  it('forwards credential status notifications and unsubscribes without exposing IPC events', () => {
    const callback = vi.fn<(status: { configured: boolean }) => void>();
    const unsubscribe = bridge.aiProse.onCredentialStatusChanged?.(callback);
    const [channel, listener] = ipc.on.mock.calls.at(-1)!;
    expect(channel).toBe('aiProse:credentialStatusChanged');
    listener({ sender: 'private' }, { configured: true });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ configured: true });
    expect(unsubscribe).toBeTypeOf('function');
    unsubscribe?.();
    expect(ipc.removeListener).toHaveBeenCalledWith(channel, listener);
  });

  it('exposes only a file reveal request with the selected local path', async () => {
    await bridge.fs.showItemInFolder?.('/project/scene.json');
    expect(ipc.invoke).toHaveBeenLastCalledWith('fs:showItemInFolder', '/project/scene.json');
  });
  it('opens a directory through the dedicated folder IPC', async () => {
    await bridge.fs.openFolder?.('/external/background');
    expect(ipc.invoke).toHaveBeenLastCalledWith('fs:openFolder', '/external/background');
  });
  it('forwards typed dialog, voice and export requests unchanged', async () => {
    const dialog = { title: 'Save', filters: [{ name: 'Video', extensions: ['mp4'] }] };
    await bridge.dialog.showSave(dialog);
    expect(ipc.invoke).toHaveBeenLastCalledWith('dialog:showSave', dialog);
    const voice = { gptRoot: '/voices' };
    await bridge.voiceAuthoring.scanCatalog(voice);
    expect(ipc.invoke).toHaveBeenLastCalledWith('voiceAuthoring:scanCatalog', voice);
    const options = { fps: 60, transparent: true, audioSources: [{ path: '/voice.wav', delayMs: 250 }] };
    await bridge.export.convert('/input.webm', '/output.mov', options);
    expect(ipc.invoke).toHaveBeenLastCalledWith('ffmpeg:convert', '/input.webm', '/output.mov', options);
    await bridge.export.startStreamExport('/output.mov', { transparent: true });
    expect(ipc.invoke).toHaveBeenLastCalledWith('ffmpeg:startStreamExport', '/output.mov', { transparent: true });
  });

  it('strips the Electron event and removes the exact status listener on unsubscribe', () => {
    const callback = vi.fn<(status: UpdateStatus) => void>();
    const unsubscribe = bridge.updater.onStatus(callback);
    const [channel, listener] = ipc.on.mock.calls.at(-1)!;
    const status: UpdateStatus = { state: 'checking', source: 'github' };
    listener({ sender: 'private' }, status);
    expect(channel).toBe('updater:status');
    expect(callback).toHaveBeenCalledExactlyOnceWith(status);
    unsubscribe();
    expect(ipc.removeListener).toHaveBeenCalledWith('updater:status', listener);
  });
});
