/** @vitest-environment jsdom */
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { act, renderHook, waitFor } from '@testing-library/react';
import { Application, Container } from 'pixi.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import { readCliProfileFile, syncCliProfileFile, writeCliProfileFile } from '../../electron/appControlBridge';
import { ExportAdapter } from '../api/adapters/ExportAdapter';
import { resolveExportEncoding } from '../api/exportEncoding';
import type { AppControlAction } from '../api/types/app-control';
import type { ExportResult } from '../api/types/export';
import { DEFAULT_PROJECT_ASSET_ROOTS, PROJECT_SCHEMA_VERSION, type ProjectState } from '../api/types/project';
import { SCENE_SCHEMA_VERSION, type PreparedCompiledScene } from '../api/types/semantic-scene';
import { DEFAULT_VIDEO_FORMAT } from '../api/types/video-format';
import type { AeonStageryElectronAPI } from '../api/types/window';
import type { BootstrapContext } from '../engine/Bootstrapper';
import { createDefaultLightingSnapshot } from '../engine/LightingSnapshot';
import { AppControlRendererBridge, type AppControlRendererDependencies } from '../services/app-control/AppControlRendererBridge';
import { discoverCliProfile } from '../services/cli/CliProfileDiscovery';
import { settingsManager, useSettings } from '../ui/SettingsStore';
import { mergeExternalLibraryMounts, useAppControlBridge } from '../ui/hooks/useAppControlBridge';

const custom = vi.hoisted(() => ({
  seek: vi.fn(), captureFrame: vi.fn(async () => null), getActiveAnimationCount: () => 0,
}));
vi.mock('../engine/CustomAnimHost', () => ({ customAnimHost: custom }));

const videoFormat = { width: 1280, height: 720, fps: 30 };
const mainPath = '/demo/scenes/main.json';

function fixture(loaded = true) {
  const project: ProjectState = {
    rootPath: '/demo', projectFilePath: '/demo/project.json',
    metadata: {
      projectId: 'p1', projectVersion: PROJECT_SCHEMA_VERSION, name: 'Demo', videoFormat,
      createdAt: '', updatedAt: '', defaultSceneId: 'main', assetRoots: DEFAULT_PROJECT_ASSET_ROOTS,
      scenes: [{ id: 'main', name: 'Main', path: 'scenes/main.json' }],
    },
  };
  const current = { project: loaded ? project : null, filePath: loaded ? mainPath : null };
  const sceneId = () => current.filePath === mainPath ? 'main' : 'other';
  const open = vi.fn<AppControlRendererDependencies['projectOpenWorkflow']['openProjectAndLoadDefaultScene']>(async () => {
    current.project = project;
    current.filePath = mainPath;
    return {
      success: true, outcome: 'project_ready_with_warnings', failureKind: null, messageKey: 'project_ready_with_warnings',
      project, scenePath: mainPath, issues: [{ severity: 'warning', message: 'migration' }],
    };
  });
  const load = vi.fn<AppControlRendererDependencies['sceneFile']['loadFromPath']>(async path => {
    current.filePath = path;
    return { success: true, path, issues: [{ severity: 'error', message: 'missing resource' }] };
  });
  const fs = {
    ensureDir: vi.fn(async (_path: string) => ({ success: true })),
    realpath: vi.fn(async (path: string) => ({ success: true, data: path })),
    writeFile: vi.fn(async (_path: string, _bytes: ArrayBuffer) => ({ success: true })),
  };
  const electronAPI = {
    fs,
    path: {
      join: async (...parts: string[]) => posix.join(...parts),
      dirname: async (path: string) => posix.dirname(path),
      relative: async (from: string, to: string) => posix.relative(from, to),
    },
    live2dRuntime: { getAvailability: async () => ({ cubism2: false, cubism3Plus: true }) },
  };
  const playback = {
    getDuration: () => 12.5, getCurrentTime: () => 4, getMasterTimeline: () => null,
    isPlaying: () => true, pause: vi.fn(), play: vi.fn(), setSilentMode: vi.fn(),
    seek: vi.fn(async (_time: number, _force?: boolean) => {}),
    prepareForExport: vi.fn(async () => ({ assertCurrent: vi.fn() })),
  };
  const live2D = {
    waitForAllLoaded: vi.fn(async () => {}), listCharacters: () => current.filePath ? ['luna'] : [],
    setLipSyncParameter: vi.fn(), clearLipSyncParameters: vi.fn(),
    setExportMode: vi.fn(), updateAll: vi.fn(async (_delta: number, _force: boolean, _time?: number) => {}),
  };
  const lighting = {
    reset: vi.fn(), syncEffects: vi.fn(), applySnapshot: vi.fn(),
    deriveLightingSnapshotAtTime: vi.fn((_time: number) => createDefaultLightingSnapshot()),
  };
  const canvas = document.createElement('canvas');
  const bytes = new Uint8Array([137, 80, 78, 71]).buffer;
  const toBlob = vi.spyOn(canvas, 'toBlob').mockImplementation(callback => {
    callback(Object.assign(new Blob(), { arrayBuffer: async () => bytes }));
  });
  const renderer = {
    canvas, resolution: 2, screen: { width: 640, height: 360 }, background: { alpha: 1, color: 0 },
    resize: vi.fn(), resetState: vi.fn(), render: vi.fn(),
  };
  const app = new Application();
  Object.defineProperty(app, 'renderer', { value: renderer });
  const subtitles = app.stage.addChild(new Container());
  const stage = {
    getApp: () => app, getLayer: () => subtitles, getWidth: () => 1920, getHeight: () => 1080,
    pauseTicker: vi.fn(), resumeTicker: vi.fn(),
  };
  const prepared: PreparedCompiledScene = {
    kind: 'prepared-compiled-scene', sourceSchemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'main',
    meta: { title: 'Main' }, durationSeconds: 12.5, actions: [],
  };
  const exportAdapter = new ExportAdapter(stage, { init: vi.fn() }, playback, lighting, live2D,
    { getPreparedSceneSnapshot: () => prepared }, null);
  const render = vi.spyOn(exportAdapter, 'export').mockResolvedValue({ success: true });
  const deps = {
    projectWorkspace: { getCurrentProject: () => current.project },
    projectOpenWorkflow: { openProjectAndLoadDefaultScene: open }, sceneFile: { loadFromPath: load },
    document: {
      get filePath() { return current.filePath; },
      getCurrentSceneDocumentView: () => current.filePath ? { sceneId: sceneId() } : null,
    },
    playback, live2D, exportAdapter, electronAPI,
  };
  const bridge = new AppControlRendererBridge(deps);
  const call = (action: AppControlAction, payload?: unknown) => bridge.execute({ requestId: action, action, payload });
  return { call, current, open, load, render, stage, renderer, subtitles, playback, live2D, lighting, fs, bytes, toBlob };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('syncs mounts independently of readiness and keeps the editor subscription across profile changes', async () => {
  const context = mockDeep<BootstrapContext>();
  const control = mockDeep<AeonStageryElectronAPI['appControl']>();
  vi.stubGlobal('aeonStageryAPI', { appControl: control });
  const unsubscribe = vi.fn();
  control.onRequest.mockReturnValue(unsubscribe);
  control.loadCliProfile.mockResolvedValue({ success: true, exists: false, externalMounts: [] });
  control.syncCliProfile.mockRejectedValueOnce(new Error('profile unavailable')).mockResolvedValue({ success: true });
  context.services.projectWorkspace.getCurrentProject.mockReturnValue(null);
  context.stores.document.getCurrentSceneDocumentView.mockReturnValue(null);
  context.adapters.character.listCharacters.mockReturnValue([]);
  const mounts = [{ id: 'cast', path: '/library' }];
  const hook = renderHook(({ ready, libraries }) => useAppControlBridge(context, ready, libraries), {
    initialProps: { ready: false, libraries: mounts },
  });
  await waitFor(() => expect(control.syncCliProfile).toHaveBeenCalledExactlyOnceWith(mounts));
  expect(control.notifyReady).not.toHaveBeenCalled();
  hook.rerender({ ready: true, libraries: mounts });
  expect(control.onRequest.mock.invocationCallOrder[0]).toBeLessThan(control.notifyReady.mock.invocationCallOrder[0]);
  hook.rerender({ ready: true, libraries: [] });
  await waitFor(() => expect(control.syncCliProfile.mock.calls).toEqual([[mounts], [[], { replace: true, baseline: mounts }]]));
  expect(control.onRequest).toHaveBeenCalledOnce();
  expect(control.notifyReady).toHaveBeenCalledOnce();
  const receive = control.onRequest.mock.calls[0][0];
  receive({ requestId: '123', action: 'status', payload: undefined });
  await waitFor(() => expect(control.sendResponse).toHaveBeenCalledWith(expect.objectContaining({
    requestId: '123', ok: true, data: expect.objectContaining({ ready: true, sceneId: null }),
  })));
  hook.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('hydrates mounts from cli-profile before notifyReady and never overwrites with [] on cold start or lock contention', async () => {
  const context = mockDeep<BootstrapContext>();
  const control = mockDeep<AeonStageryElectronAPI['appControl']>();
  vi.stubGlobal('aeonStageryAPI', { appControl: control });
  control.onRequest.mockReturnValue(vi.fn());
  control.syncCliProfile.mockResolvedValue({ success: true });

  const profileMounts = [{
    id: 'game',
    path: 'C:/Users/admin/AppData/Local/WebGAL_Terre_MyGO_v3.1.0/public/games/short/game',
  }];
  let resolveProfile!: (value: { success: boolean; exists: boolean; externalMounts: typeof profileMounts }) => void;
  control.loadCliProfile.mockImplementation(() => new Promise(resolve => { resolveProfile = resolve; }));

  const onHydrate = vi.fn();
  const hook = renderHook(
    ({ ready, libraries }) => useAppControlBridge(context, ready, libraries, onHydrate),
    { initialProps: { ready: true, libraries: [] as Array<{ id: string; path: string }> } },
  );

  // While cli-profile hydration is pending, neither syncCliProfile([]) nor notifyReady() may run.
  expect(control.syncCliProfile).not.toHaveBeenCalled();
  expect(control.notifyReady).not.toHaveBeenCalled();

  resolveProfile({ success: true, exists: true, externalMounts: profileMounts });

  await waitFor(() => expect(onHydrate).toHaveBeenCalledExactlyOnceWith(profileMounts));
  await waitFor(() => expect(control.notifyReady).toHaveBeenCalledOnce());
  expect(onHydrate.mock.invocationCallOrder[0]).toBeLessThan(control.notifyReady.mock.invocationCallOrder[0]);
  // Even before the parent rerenders with hydrated libraries, empty [] must never be synced.
  expect(control.syncCliProfile).not.toHaveBeenCalled();

  // Rerendering with the hydrated mounts settles cleanly without redundant writes.
  hook.rerender({ ready: true, libraries: profileMounts });
  await Promise.resolve();
  expect(control.syncCliProfile).not.toHaveBeenCalled();

  // Only a subsequent explicit user edit removes mounts with replace:true.
  hook.rerender({ ready: true, libraries: [] });
  await waitFor(() => expect(control.syncCliProfile).toHaveBeenCalledExactlyOnceWith([], { replace: true, baseline: profileMounts }));
});

it('merges origin-local mounts with cli-profile mounts without dropping either', async () => {
  const context = mockDeep<BootstrapContext>();
  const control = mockDeep<AeonStageryElectronAPI['appControl']>();
  vi.stubGlobal('aeonStageryAPI', { appControl: control });
  control.onRequest.mockReturnValue(vi.fn());
  control.syncCliProfile.mockResolvedValue({ success: true });

  const profileMounts = [{ id: 'game', path: 'C:\\Assets\\Game\\' }];
  const localMounts = [
    { id: 'game', path: 'C:/Assets/OldGame' },
    { id: 'local', path: 'D:/LocalLib' },
  ];
  const expectedMerged = [
    { id: 'game', path: 'C:/Assets/Game' },
    { id: 'local', path: 'D:/LocalLib' },
  ];
  expect(mergeExternalLibraryMounts(localMounts, profileMounts)).toEqual(expectedMerged);

  control.loadCliProfile.mockResolvedValue({ success: true, exists: true, externalMounts: profileMounts });
  const onHydrate = vi.fn();
  const hook = renderHook(
    ({ ready, libraries }) => useAppControlBridge(context, ready, libraries, onHydrate),
    { initialProps: { ready: true, libraries: localMounts } },
  );

  await waitFor(() => expect(onHydrate).toHaveBeenCalledExactlyOnceWith(expectedMerged));
  await waitFor(() => expect(control.syncCliProfile).toHaveBeenCalledExactlyOnceWith(expectedMerged));
  hook.rerender({ ready: true, libraries: expectedMerged });
  await Promise.resolve();
  expect(control.syncCliProfile).toHaveBeenCalledOnce();
});

it('does not block notifyReady or overwrite cli-profile with [] when loading cli-profile fails', async () => {
  const context = mockDeep<BootstrapContext>();
  const control = mockDeep<AeonStageryElectronAPI['appControl']>();
  vi.stubGlobal('aeonStageryAPI', { appControl: control });
  control.onRequest.mockReturnValue(vi.fn());
  control.loadCliProfile.mockResolvedValue({
    success: false, exists: true, externalMounts: [], error: 'Invalid JSON',
  });
  control.syncCliProfile.mockResolvedValue({ success: true });

  renderHook(
    ({ ready, libraries }) => useAppControlBridge(context, ready, libraries, vi.fn()),
    { initialProps: { ready: true, libraries: [] } },
  );

  await waitFor(() => expect(control.notifyReady).toHaveBeenCalledOnce());
  expect(control.syncCliProfile).not.toHaveBeenCalled();
});

it('recovers cli-profile externalMounts into SettingsStore when localStorage starts empty and keeps cli-profile intact', async () => {
  const userData = await fs.mkdtemp(join(tmpdir(), 'aeon-profile-hydrate-'));
  const previousMounts = settingsManager.get('externalLibraryMounts');
  try {
    settingsManager.set('externalLibraryMounts', []);
    const mountPath = join(userData, 'games', 'short', 'game');
    await writeCliProfileFile(userData, [{ id: 'game--assets-', path: mountPath }]);

    const context = mockDeep<BootstrapContext>();
    const control = mockDeep<AeonStageryElectronAPI['appControl']>();
    vi.stubGlobal('aeonStageryAPI', { appControl: control });
    control.onRequest.mockReturnValue(vi.fn());
    control.loadCliProfile.mockImplementation(async () => {
      const read = await readCliProfileFile(userData);
      return read.status === 'ok'
        ? { success: true, exists: true, externalMounts: read.externalMounts }
        : read.status === 'missing'
          ? { success: true, exists: false, externalMounts: [] }
          : { success: false, exists: true, externalMounts: [], error: read.error };
    });
    control.syncCliProfile.mockImplementation(async (mounts, options) => {
      await syncCliProfileFile(userData, mounts, options);
      return { success: true };
    });

    const hook = renderHook(() => {
      const { settings, setSetting } = useSettings();
      useAppControlBridge(context, true, settings.externalLibraryMounts, (hydrated) => {
        setSetting('externalLibraryMounts', hydrated);
      });
      return { settings, setSetting };
    });

    await waitFor(() => expect(control.notifyReady).toHaveBeenCalledOnce());
    // SettingsStore (used by ProjectResourceService/Bootstrapper) has hydrated @mount/game--assets- before ready.
    const expectedPath = mountPath.replace(/\\/g, '/').replace(/\/+$/, '');
    expect(settingsManager.get('externalLibraryMounts')).toEqual([{ id: 'game--assets-', path: expectedPath }]);
    expect(hook.result.current.settings.externalLibraryMounts).toEqual([{ id: 'game--assets-', path: expectedPath }]);
    // cli-profile.json was never wiped to [].
    expect(discoverCliProfile({ AEON_USER_DATA: userData })).toEqual({
      libraryRoot: userData,
      externalMounts: [{ id: 'game--assets-', path: mountPath }],
    });
    expect(control.syncCliProfile).not.toHaveBeenCalled();

    // Explicit post-hydration removal still persists cleanly to cli-profile.json.
    act(() => {
      hook.result.current.setSetting('externalLibraryMounts', []);
    });
    await waitFor(() => expect(discoverCliProfile({ AEON_USER_DATA: userData }).externalMounts).toEqual([]));
    hook.unmount();
  } finally {
    settingsManager.set('externalLibraryMounts', previousMounts);
    await fs.rm(userData, { recursive: true, force: true });
  }
});

describe('editor control requests', () => {
  it('reports the live workspace and waits for character loading before completing open', async () => {
    const { call, open, load, live2D } = fixture(false);
    expect(await call('status')).toEqual({ requestId: 'status', ok: true, data: {
      ready: true, busy: false, activeOperation: null, headless: false,
      projectDir: null, projectName: null, scenePath: null, sceneId: null, durationSeconds: null,
      videoFormat: null, loadedCharacterIds: [], live2dAvailable: { cubism2: false, cubism3Plus: true },
    } });
    let finish!: () => void;
    live2D.waitForAllLoaded.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const opening = call('open', { projectDir: '/demo', sceneRelPath: './scenes/main.json' });
    await vi.waitFor(() => expect(live2D.waitForAllLoaded).toHaveBeenCalledOnce());
    expect(await call('status')).toMatchObject({ data: { busy: true, activeOperation: 'open' } });
    finish();
    expect(await opening).toMatchObject({ ok: true, data: {
      projectDir: '/demo', projectName: 'Demo', scenePath: mainPath, sceneId: 'main',
      durationSeconds: 12.5, errorCount: 0, warningCount: 1,
    } });
    expect(open).toHaveBeenCalledExactlyOnceWith('/demo');
    expect(load).not.toHaveBeenCalled();
    expect(await call('status')).toMatchObject({ data: {
      busy: false, activeOperation: null, projectDir: '/demo', projectName: 'Demo', sceneId: 'main',
      scenePath: mainPath, durationSeconds: 12.5, loadedCharacterIds: ['luna'], videoFormat,
    } });
  });

  it('loads the requested scene after opening and reloads either the active file or another relative file', async () => {
    const { call, load, live2D } = fixture(false);
    expect(await call('reload')).toMatchObject({ ok: false, error: { code: 'no_scene_loaded' } });
    const other = { sceneId: 'other', scenePath: '/demo/scenes/other.json', errorCount: 1, warningCount: 0 };
    expect(await call('open', { projectDir: '/demo', sceneRelPath: 'scenes\\other.json' })).toMatchObject({ ok: true, data: other });
    expect(await call('reload')).toMatchObject({ ok: true, data: other });
    expect(await call('reload', { sceneRelPath: 'scenes/main.json' })).toMatchObject({ ok: true, data: { sceneId: 'main' } });
    expect(load.mock.calls).toEqual([[other.scenePath], [other.scenePath], [mainPath]]);
    expect(live2D.waitForAllLoaded).toHaveBeenCalledTimes(3);
  });

  it('rejects unsafe paths before changing the workspace and checks canonical containment', async () => {
    const { call, open, load, fs } = fixture();
    for (const sceneRelPath of ['../out', 'scenes/../../out', '..\\out', '/out', 'D:\\out', '\\\\host\\out', '', 9]) {
      for (const action of ['open', 'reload'] as const) {
        expect(await call(action, { projectDir: '/demo', sceneRelPath })).toMatchObject({ error: { code: 'invalid_argument' } });
      }
    }
    expect(await call('open', { projectDir: '  ' })).toMatchObject({ error: { code: 'invalid_argument' } });
    fs.realpath.mockImplementation(async path => ({ success: true, data: path === '/demo' ? path : '/demo-other/scene.json' }));
    expect(await call('open', { projectDir: '/demo', sceneRelPath: 'linked/scene.json' })).toMatchObject({ error: { code: 'invalid_argument' } });
    expect(await call('reload', { sceneRelPath: 'linked/scene.json' })).toMatchObject({ error: { code: 'invalid_argument' } });
    expect(open).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('keeps the lock until a cancelled scene load settles, then accepts another load', async () => {
    const { call, live2D } = fixture();
    let finish!: () => void;
    live2D.waitForAllLoaded.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = call('reload');
    await vi.waitFor(() => expect(live2D.waitForAllLoaded).toHaveBeenCalledOnce());
    for (const action of ['open', 'reload', 'render', 'snapshot'] as const) {
      expect(await call(action)).toMatchObject({ ok: false, error: { code: 'busy' } });
    }
    expect(await call('cancel')).toMatchObject({ data: { cancelled: true, activeOperation: 'reload' } });
    expect(await call('status')).toMatchObject({ data: { busy: true, activeOperation: 'reload' } });
    finish();
    expect(await pending).toMatchObject({ error: { code: 'cancelled' } });
    expect(await call('cancel')).toMatchObject({ data: { cancelled: false, activeOperation: null } });
    expect(await call('reload')).toMatchObject({ ok: true });
  });
});

describe('snapshot capture', () => {
  it('validates times, destinations and dimensions before touching the renderer or disk', async () => {
    const { call, fs, renderer } = fixture();
    const valid = { outputDir: '/out', times: [0] };
    for (const payload of [
      {}, { times: [1] }, { ...valid, outputPath: '/one.png' }, { times: [1, 2], outputPath: '/one.png' },
      { ...valid, outputDir: ' ' }, { ...valid, width: 0 }, { ...valid, height: -1 },
      { ...valid, scale: Number.NaN }, { ...valid, scale: 0 }, { ...valid, width: '64' },
      ...[[], [Infinity], [NaN], [0, -1], '1', [null]].map(times => ({ ...valid, times })),
    ]) {
      expect(await call('snapshot', payload)).toMatchObject({ ok: false, error: { code: 'invalid_argument' } });
    }
    expect(fs.ensureDir).not.toHaveBeenCalled();
    expect(renderer.resize).not.toHaveBeenCalled();
  });

  it('renders exact off-grid timestamps in request order and writes a clean PNG per frame', async () => {
    const { call, fs, stage, renderer, playback, lighting, live2D, subtitles, toBlob, bytes } = fixture();
    const times = [1.501, 0, 1.501];
    const paths = ['/out/frame-0001-t1.501s.png', '/out/frame-0002-t0.000s.png', '/out/frame-0003-t1.501s.png'];
    renderer.render.mockImplementation(() => { expect(subtitles.visible).toBe(false); });
    const result = await call('snapshot', { times, outputDir: '/out', scale: 0.5, includeSubtitles: false });
    expect(result).toEqual({ requestId: 'snapshot', ok: true, data: {
      frames: times.map((time, i) => ({ time, path: paths[i], width: 640, height: 360 })),
    } });
    expect(fs.ensureDir).toHaveBeenCalledExactlyOnceWith('/out');
    expect(fs.writeFile.mock.calls).toEqual(paths.map(path => [path, bytes]));
    expect(toBlob.mock.calls.map(([, type]) => type)).toEqual(times.map(() => 'image/png'));
    expect(playback.prepareForExport).toHaveBeenCalledOnce();
    expect(playback.seek.mock.calls).toEqual([[1.501], [1.501], [0], [1.501], [4, true]]);
    expect(live2D.updateAll.mock.calls).toEqual(times.map(t => [0, true, t * 1000]));
    expect(custom.seek.mock.calls).toEqual(times.map(t => [t]));
    expect(lighting.deriveLightingSnapshotAtTime.mock.calls.map(([t]) => t)).toEqual(times);
    expect(lighting.applySnapshot).toHaveBeenCalledTimes(3);
    expect(stage.pauseTicker).toHaveBeenCalledOnce();
    expect(stage.resumeTicker).toHaveBeenCalledOnce();
    expect(subtitles.visible).toBe(true);
    expect(playback.play).toHaveBeenCalledOnce();
  });

  it('stops between frames on cancel and restores the editor before releasing the lock', async () => {
    const { call, fs, stage, live2D, playback } = fixture();
    fs.writeFile.mockImplementationOnce(async () => {
      expect(await call('cancel')).toMatchObject({ data: { cancelled: true, activeOperation: 'snapshot' } });
      return { success: true };
    });
    expect(await call('snapshot', { outputDir: '/out', times: [1, 2] })).toMatchObject({ error: { code: 'cancelled' } });
    expect(fs.writeFile).toHaveBeenCalledOnce();
    expect(stage.resumeTicker).toHaveBeenCalledOnce();
    expect(live2D.setExportMode).toHaveBeenLastCalledWith(false);
    expect(playback.seek).toHaveBeenLastCalledWith(4, true);
    expect(await call('status')).toMatchObject({ data: { busy: false } });
  });

  it('restores dimensions, subtitles, silent and export modes on write failure and permits retry', async () => {
    const { call, fs, renderer, stage, playback, live2D, subtitles } = fixture();
    fs.writeFile.mockResolvedValueOnce({ success: false });
    const request = { outputPath: '/out/still.png', times: [2], width: 960, includeSubtitles: false };
    expect(await call('snapshot', request)).toMatchObject({ ok: false, error: { code: 'snapshot_failed' } });
    expect(renderer.resize).toHaveBeenLastCalledWith(640, 360, 2);
    expect(subtitles.visible).toBe(true);
    expect(stage.resumeTicker).toHaveBeenCalledOnce();
    expect(playback.setSilentMode.mock.calls).toEqual([[true], [false]]);
    expect(live2D.setExportMode.mock.calls).toEqual([[true], [false]]);
    expect(playback.seek).toHaveBeenLastCalledWith(4, true);
    expect(await call('snapshot', request)).toMatchObject({ ok: true, data: {
      frames: [{ time: 2, path: request.outputPath, width: 960, height: 540 }],
    } });
  });
});

describe('render requests', () => {
  it('derives output and encoding defaults from project and extension and reports actual encoding', async () => {
    const { call, render, fs, current } = fixture();
    const encoding = { implementation: 'ffmpeg', encoder: 'prores_ks', attempt: 1, fallbackReason: 'software' } as const;
    render.mockResolvedValueOnce({ success: true, encoding });
    const outputPath = '/exports/video.MOV';
    expect(await call('render', { outputPath })).toMatchObject({ ok: true, data: {
      ...videoFormat, outputPath, durationSeconds: 12.5, encodingInfo: encoding, fallbackReason: 'software',
    } });
    expect(fs.ensureDir).toHaveBeenCalledWith('/exports');
    expect(fs.ensureDir.mock.invocationCallOrder[0]).toBeLessThan(render.mock.invocationCallOrder[0]);
    const [config, progress, signal] = render.mock.calls[0];
    expect(config).toMatchObject({
      ...videoFormat, format: 'mov', codec: 'prores_ks', outputPath, rangeStart: 0, rangeEnd: 12.5,
      includeAudio: true, includeSubtitles: true,
    });
    expect(resolveExportEncoding(config)).toMatchObject({ videoCodec: 'prores', implementation: 'ffmpeg' });
    expect(typeof progress).toBe('function');
    expect(signal?.aborted).toBe(false);
    delete current.project!.metadata.videoFormat;
    expect(await call('render', { outputPath: '/out.mp4' })).toMatchObject({ data: DEFAULT_VIDEO_FORMAT });
    expect(render.mock.calls[1][0]).toMatchObject({ format: 'mp4', codec: 'libx264' });
  });

  it('passes explicit ranges and encoding options through the export resolver and rejects invalid combinations', async () => {
    const { call, render } = fixture();
    const request = {
      outputPath: '/out.mp4', width: 640, height: 480, fps: 24, rangeStart: 1.5, rangeEnd: 4,
      includeAudio: false, includeSubtitles: false, codec: 'hevc', encoder: 'libx265', crf: 20, speed: 'quality',
    };
    expect(await call('render', request)).toMatchObject({ data: { durationSeconds: 2.5, width: 640, height: 480, fps: 24 } });
    const config = render.mock.calls[0][0];
    expect(config).toMatchObject({ includeAudio: false, includeSubtitles: false, rangeStart: 1.5, rangeEnd: 4 });
    expect(resolveExportEncoding(config)).toMatchObject({
      implementation: 'ffmpeg', videoCodec: 'hevc', encoder: 'libx265', rateControl: { mode: 'crf', crf: 20 }, speed: 'quality',
    });
    for (const patch of [{ outputPath: ' ' }, { rangeEnd: 0 }, { crf: 52 }, { encoder: 'libx264' }, { fps: 0 }]) {
      expect(await call('render', { ...request, ...patch })).toMatchObject({ error: { code: 'invalid_argument' } });
    }
    expect(render).toHaveBeenCalledOnce();
  });

  it('propagates abort to an active export and maps export failures', async () => {
    const { call, render } = fixture();
    render.mockImplementationOnce((_config, _progress, signal) => new Promise<ExportResult>(resolve => {
      signal?.addEventListener('abort', () => resolve({ success: false, cancelled: true }));
    }));
    const pending = call('render', { outputPath: '/out.mp4' });
    await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
    expect(await call('status')).toMatchObject({ data: { busy: true, activeOperation: 'render' } });
    expect(await call('cancel')).toMatchObject({ data: { cancelled: true, activeOperation: 'render' } });
    expect(render.mock.calls[0][2]?.aborted).toBe(true);
    expect(await pending).toMatchObject({ error: { code: 'cancelled' } });
    render.mockResolvedValueOnce({ success: false, error: 'encoder failed' });
    expect(await call('render', { outputPath: '/out.mp4' })).toMatchObject({ error: { code: 'render_failed' } });
  });
});

it('drops cached IDs deleted by another origin without syncing them back', async () => {
  const context = mockDeep<BootstrapContext>();
  const control = mockDeep<AeonStageryElectronAPI['appControl']>();
  vi.stubGlobal('aeonStageryAPI', { appControl: control });
  control.loadCliProfile.mockResolvedValue({
    success: true, exists: true, externalMounts: [], deletedMountIds: ['game'],
  });
  const hydrate = vi.fn();
  renderHook(() => useAppControlBridge(context, false, [{ id: 'game', path: '/old' }], hydrate));
  await waitFor(() => expect(hydrate).toHaveBeenCalledExactlyOnceWith([]));
  expect(control.syncCliProfile).not.toHaveBeenCalled();
});

it('loads explicit mounts independently of default localStorage', async () => {
  const context = mockDeep<BootstrapContext>();
  const control = mockDeep<AeonStageryElectronAPI['appControl']>();
  vi.stubGlobal('aeonStageryAPI', { appControl: control });
  const custom = [{ id: 'custom', path: '/custom' }];
  control.loadCliProfile.mockResolvedValue({
    success: true, exists: true, externalMounts: custom, explicitProfile: true,
  });
  const hydrate = vi.fn();
  renderHook(() => useAppControlBridge(context, false, [{ id: 'local', path: '/local' }], hydrate));
  await waitFor(() => expect(hydrate).toHaveBeenCalledExactlyOnceWith(custom, true));
  expect(control.syncCliProfile).not.toHaveBeenCalled();
});
