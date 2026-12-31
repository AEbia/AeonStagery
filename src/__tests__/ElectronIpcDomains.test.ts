import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ProjectAgentSupplementRequest } from '../api/types/project-agent-ipc';
import type { AiConversationResponse } from '../api/types/ai-conversation';
import type { AppControlAction, AppControlBridgeInfo, AppControlIpcRequest } from '../api/types/app-control';
import { discoverCliProfile } from '../services/cli/CliProfileDiscovery';
import type { IpcWindowContext } from '../../electron/ipc/windows';

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  listeners: new Map<string, (...args: any[]) => void>(),
  protocols: new Map<string, (...args: any[]) => any>(),
  userData: '',
  encryptionAvailable: vi.fn(() => false),
  quit: vi.fn(),
  relaunch: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => electron.userData,
    getVersion: () => '0.8.2-beta',
    quit: electron.quit,
    relaunch: electron.relaunch,
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => {
      if (electron.handlers.has(channel)) throw new Error(`Duplicate IPC handler: ${channel}`);
      electron.handlers.set(channel, handler);
    },
    on: (channel: string, handler: (...args: any[]) => void) => {
      if (electron.listeners.has(channel)) throw new Error(`Duplicate IPC listener: ${channel}`);
      electron.listeners.set(channel, handler);
    },
  },
  safeStorage: {
    isEncryptionAvailable: electron.encryptionAvailable,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
  protocol: {
    handle: (scheme: string, handler: (...args: any[]) => any) => electron.protocols.set(scheme, handler),
  },
  shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: {},
}));
vi.mock('electron-updater', () => ({ autoUpdater: {}, NsisUpdater: vi.fn() }));
vi.mock('../../electron/githubReleaseProvider', () => ({ GitHubReleaseProvider: class {} }));

import { registerIpcHandlers } from '../../electron/ipc';
import * as aiProvider from '../../electron/aiConversationProvider';
import * as gptSovits from '../../electron/gpt-sovits';
import * as voiceAuthoring from '../../electron/voice-authoring';
import { EmbeddedCollaborationServer } from '../../electron/embeddedCollaborationServer';

function createWindow(id: number) {
  const webContents = Object.assign(new EventEmitter(), {
    id,
    mainFrame: { frameTreeNodeId: id * 10 },
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
    reloadIgnoringCache: vi.fn(),
  });
  const window = {
    webContents,
    isDestroyed: vi.fn(() => false),
    close: vi.fn(),
  };
  return { window: window as unknown as BrowserWindow, webContents, destroyed: window.isDestroyed };
}

function eventFor(window: BrowserWindow, senderFrame = window.webContents.mainFrame): IpcMainInvokeEvent {
  return { sender: window.webContents, senderFrame } as IpcMainInvokeEvent;
}

function invoke(channel: string, event?: IpcMainInvokeEvent, ...args: unknown[]) {
  const handler = electron.handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return handler(event, ...args);
}

function publish(channel: string, event: IpcMainInvokeEvent, payload: unknown) {
  const listener = electron.listeners.get(channel);
  if (!listener) throw new Error(`Missing IPC listener: ${channel}`);
  listener(event, payload);
}

const response: AiConversationResponse = {
  message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] },
};
const endpoint = 'https://ai.example.test/v1';
const loopbackFetch = globalThis.fetch;
function conversationRequest(requestId: string, targetEndpoint = endpoint) {
  return {
    requestId,
    request: {
      endpoint: targetEndpoint,
      model: 'model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    },
  };
}

let windows: IpcWindowContext;
let editor: ReturnType<typeof createWindow>;
let tools: ReturnType<typeof createWindow>;
let agent: ReturnType<typeof createWindow>;
let ipc: ReturnType<typeof registerIpcHandlers>;
let loadRenderer: Mock<(window: BrowserWindow) => Promise<void>>;

beforeEach(async () => {
  electron.encryptionAvailable.mockReturnValue(false);
  electron.handlers.clear();
  electron.listeners.clear();
  electron.protocols.clear();
  electron.userData = await mkdtemp(join(tmpdir(), 'aeon-ipc-domains-'));
  vi.stubGlobal('process', { ...process, resourcesPath: electron.userData });
  editor = createWindow(1);
  tools = createWindow(2);
  agent = createWindow(3);
  windows = {
    get mainWindow() { return editor.window; },
    get workspaceToolsWindow() { return tools.window; },
    get agentWindow() { return agent.window; },
    createWorkspaceToolsWindow: vi.fn(() => tools.window),
    createAgentWindow: vi.fn(() => agent.window),
  };
  loadRenderer = vi.fn(async (_window: BrowserWindow) => {});
  ipc = registerIpcHandlers(windows, { isDev: true, isHeadless: true, loadFromDist: false, loadRenderer });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ id: 'model', context_length: 8192 }] })));
});

afterEach(async () => {
  await ipc.appControl.beforeQuit();
  aiProvider.setAiConversationLogSink(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(electron.userData, { recursive: true, force: true });
});

describe('Electron IPC domain composition', () => {
  it('registers every domain once and waits for readiness before native integrations', async () => {
    const channels = [...electron.handlers.keys(), ...electron.listeners.keys()];
    const counts = Object.fromEntries([
      ['aiProse', 8], ['aiConversation', 2], ['fs', 14], ['dialog', 2], ['templates', 4],
      ['app', 5], ['appControl', 4], ['betaState', 2], ['crash', 4], ['workspaceTools', 8], ['projectAgent', 30],
      ['collaborationServer', 5], ['path', 7], ['updater', 4], ['export', 1],
    ]);
    expect(channels).toHaveLength(100);
    expect(channels).toContain('fs:openFolder');
    for (const [domain, count] of Object.entries(counts)) {
      expect(channels.filter(channel => channel.startsWith(`${domain}:`))).toHaveLength(count);
    }
    expect(electron.protocols.size).toBe(0);
    vi.stubEnv('AEON_DISABLE_CONTROL_BRIDGE', '1');
    await ipc.onReady();
    await expect(readFile(join(electron.userData, 'control-bridge.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const channel of [
      'runtime:getLive2DAvailability', 'runtime:getLive2DStatus', 'runtime:refreshLive2DStatus',
      'runtime:openLive2DDirectory', 'app:openExternal', 'ffmpeg:convert',
      'gptSovits:status', 'voiceAuthoring:scanCatalog',
    ]) {
      expect(electron.handlers.has(channel), channel).toBe(true);
    }
    expect([...electron.protocols.keys()].sort()).toEqual(['aeon-runtime', 'asset']);
  });

  it('accepts CLI profile loads and updates only from the editor main frame and protects existing mounts', async () => {
    const mounts = [{ id: 'art', path: join(electron.userData, 'art') }];
    const extra = { id: 'game', path: join(electron.userData, 'game') };
    const sync = (event: IpcMainInvokeEvent, value = mounts, options?: unknown) => (
      invoke('appControl:syncCliProfile', event, value, options)
    );
    expect(await invoke('appControl:loadCliProfile', eventFor(agent.window))).toMatchObject({ success: false });
    expect(await invoke('appControl:loadCliProfile', eventFor(editor.window))).toEqual({
      success: true, exists: false, externalMounts: [],
    });

    expect(await sync(eventFor(agent.window))).toMatchObject({ success: false });
    expect(await sync(eventFor(editor.window, tools.window.webContents.mainFrame))).toMatchObject({ success: false });
    expect(await sync(eventFor(editor.window))).toEqual({ success: true });
    const invalid = [{ id: '../invalid', path: 'art' }];
    expect(await invoke('appControl:syncCliProfile', eventFor(editor.window), invalid)).toMatchObject({ success: false });
    expect(await sync(eventFor(editor.window), mounts, { replace: 'yes' })).toMatchObject({ success: false });

    // Empty sync without replace:true must preserve existing externalMounts.
    expect(await sync(eventFor(editor.window), [])).toEqual({ success: true });
    expect(await invoke('appControl:loadCliProfile', eventFor(editor.window))).toEqual({
      success: true, exists: true, externalMounts: mounts,
    });
    expect(discoverCliProfile({ AEON_USER_DATA: electron.userData })).toEqual({
      libraryRoot: electron.userData, externalMounts: mounts,
    });

    // Non-replacing sync with another mount merges with existing profile mounts.
    expect(await sync(eventFor(editor.window), [extra])).toEqual({ success: true });
    expect(discoverCliProfile({ AEON_USER_DATA: electron.userData })).toEqual({
      libraryRoot: electron.userData, externalMounts: [...mounts, extra],
    });

    // Explicit replace:true allows clearing mounts after user action.
    expect(await sync(eventFor(editor.window), [], { replace: true, baseline: [...mounts, extra] })).toEqual({ success: true });
    expect(discoverCliProfile({ AEON_USER_DATA: electron.userData })).toEqual({
      libraryRoot: electron.userData, externalMounts: [],
    });

    // Honors explicit AEON_CLI_PROFILE override when loading mounts.
    const explicitProfile = join(electron.userData, 'explicit-cli-profile.json');
    await writeFile(explicitProfile, JSON.stringify({ version: 1, libraryRoot: extra.path, externalMounts: [extra] }), 'utf8');
    vi.stubEnv('AEON_CLI_PROFILE', explicitProfile);
    expect(await invoke('appControl:loadCliProfile', eventFor(editor.window))).toEqual({
      success: true, exists: true, explicitProfile: true, externalMounts: [extra],
    });
    expect(await sync(eventFor(editor.window), mounts, { replace: true, baseline: [extra] }))
      .toEqual({ success: true });
    expect(discoverCliProfile({ AEON_CLI_PROFILE: explicitProfile })).toEqual({
      libraryRoot: extra.path, externalMounts: mounts,
    });
    expect(discoverCliProfile({ AEON_USER_DATA: electron.userData }).externalMounts).toEqual([]);
  });

  it('routes concurrent HTTP requests to the ready editor and fails pending work on renderer loss', async () => {
    const filename = join(electron.userData, 'custom-control.json');
    vi.stubEnv('AEON_DISABLE_CONTROL_BRIDGE', undefined);
    vi.stubEnv('AEON_CONTROL_BRIDGE_FILE', `  ${filename}  `);
    vi.stubEnv('AEON_CONTROL_PORT', undefined);
    await ipc.onReady();
    const info: AppControlBridgeInfo = JSON.parse(await readFile(filename, 'utf8'));
    const control = async (action: AppControlAction, payload?: unknown) => {
      const response = await loopbackFetch(`http://${info.host}:${info.port}/v1/control`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.token}` },
        body: JSON.stringify({ action, payload }),
      });
      const body: unknown = await response.json();
      return body;
    };
    const requests = new Map<string, AppControlIpcRequest>();
    editor.webContents.send.mockImplementation((channel: string, request: AppControlIpcRequest) => {
      if (channel === 'appControl:request') requests.set(request.action, request);
    });
    publish('appControl:rendererReady', eventFor(tools.window), undefined);
    const unavailable = await control('status');
    expect(unavailable).toMatchObject({
      ok: true, action: 'status', data: { ready: false, busy: false, headless: true, loadedCharacterIds: [] },
    });
    expect(await control('open')).toMatchObject({ ok: false, error: { code: 'renderer_not_ready' } });
    expect(requests.size).toBe(0);

    const editorEvent = eventFor(editor.window);
    publish('appControl:rendererReady', editorEvent, undefined);
    const status = control('status');
    await vi.waitFor(() => expect(requests.has('status')).toBe(true));
    publish('appControl:response', editorEvent, {
      requestId: requests.get('status')!.requestId, ok: true, data: { ready: true, busy: true, headless: false },
    });
    expect(await status).toMatchObject({ ok: true, data: { ready: true, busy: true, headless: true } });
    requests.clear();
    const payload = { outputPath: 'demo.mp4' };
    const render = control('render', payload);
    const snapshot = control('snapshot');
    const cancel = control('cancel');
    await vi.waitFor(() => expect(requests.size).toBe(3));
    expect(requests.get('render')?.payload).toEqual(payload);
    const requestId = requests.get('cancel')!.requestId;
    publish('appControl:response', eventFor(agent.window), { requestId, ok: true, data: { cancelled: false } });
    publish('appControl:response', editorEvent, { requestId, ok: true, data: { cancelled: true } });
    expect(await cancel).toEqual({ ok: true, action: 'cancel', data: { cancelled: true } });
    ipc.appControl.onRendererLost();
    for (const response of await Promise.all([render, snapshot])) {
      expect(response).toMatchObject({ ok: false, error: { code: 'renderer_unavailable' } });
    }
    expect(await control('status')).toEqual(unavailable);
    publish('appControl:rendererReady', editorEvent, undefined);
    editor.destroyed.mockReturnValue(true);
    expect(await control('status')).toEqual(unavailable);
  });

  it('keeps workspace relay permissions and follows recreated editor windows', async () => {
    const payload = { requestId: 'result-1', success: true };
    publish('workspaceTools:commandResult', eventFor(agent.window), payload);
    expect(tools.webContents.send).not.toHaveBeenCalled();
    publish('workspaceTools:commandResult', eventFor(editor.window), payload);
    expect(tools.webContents.send).toHaveBeenCalledWith('workspaceTools:commandResult', payload);

    const oldEditor = editor;
    editor = createWindow(4);
    expect(await invoke('workspaceTools:open', eventFor(oldEditor.window))).toEqual({ success: false });
    expect(await invoke('workspaceTools:open', eventFor(editor.window))).toEqual({ success: true });
    expect(windows.createWorkspaceToolsWindow).toHaveBeenCalledOnce();
    publish('workspaceTools:command', eventFor(tools.window), payload);
    expect(editor.webContents.send).toHaveBeenCalledWith('workspaceTools:command', payload);
    expect(oldEditor.webContents.send).not.toHaveBeenCalled();
    tools.destroyed.mockReturnValue(true);
    expect(await invoke('workspaceTools:getWindowState', eventFor(editor.window))).toEqual({ open: false });
  });

  it('limits persisted beta state to the editor and preserves its file location', async () => {
    expect(await invoke('betaState:save', eventFor(tools.window), 'first-lesson', {})).toMatchObject({ success: false });
    expect(await invoke('betaState:load', eventFor(agent.window), 'first-lesson')).toBeNull();
    const value = { completed: true };
    expect(await invoke('betaState:save', eventFor(editor.window), 'first-lesson', value)).toEqual({ success: true });
    expect(await invoke('betaState:load', eventFor(editor.window), 'first-lesson')).toEqual(value);
    expect(JSON.parse(await readFile(join(electron.userData, 'beta/first-lesson.json'), 'utf8'))).toEqual(value);
  });

  it('reads an existing saved key for a newly opened Agent without saving again', async () => {
    electron.encryptionAvailable.mockReturnValue(true);
    await writeFile(join(electron.userData, 'ai-prose-credential.json'), JSON.stringify({
      schemaVersion: 1, ciphertext: Buffer.from('previously-saved-fixture-key').toString('base64'),
    }));
    expect(await invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .toEqual({ configured: true });
    expect(await invoke('aiProse:getCredentialStatus', eventFor(editor.window)))
      .toEqual({ configured: true });
  });

  it('recovers an existing saved key after the OS credential store becomes available', async () => {
    await writeFile(join(electron.userData, 'ai-prose-credential.json'), JSON.stringify({
      schemaVersion: 1, ciphertext: Buffer.from('previously-saved-fixture-key').toString('base64'),
    }));
    // An early status check must not permanently cache a saved key as absent.
    await expect(invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .rejects.toThrow('系统密钥存储暂不可用');
    electron.encryptionAvailable.mockReturnValue(true);
    expect(await invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .toEqual({ configured: true });
  });

  it('reports unreadable stored credentials as read failures and permits replacement', async () => {
    electron.encryptionAvailable.mockReturnValue(true);
    await writeFile(join(electron.userData, 'ai-prose-credential.json'), '{broken');
    await expect(invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .rejects.toThrow('已保存的 AI 密钥无法解密或文件格式无效');
    expect(await invoke('aiProse:setCredential', eventFor(editor.window), 'replacement-fixture-key'))
      .toEqual({ success: true });
    expect(await invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .toEqual({ configured: true });
  });

  it('rejects unauthorized status queries instead of reporting a missing key', async () => {
    await expect(invoke('aiProse:getCredentialStatus', eventFor(tools.window)))
      .rejects.toThrow('Unauthorized AI prose sender.');
    const subframe = eventFor(agent.window, { frameTreeNodeId: 999 } as Electron.WebFrameMain);
    await expect(invoke('aiProse:getCredentialStatus', subframe))
      .rejects.toThrow('Unauthorized AI prose sender.');
  });

  it('notifies the open Agent only after successful credential mutations', async () => {
    electron.encryptionAvailable.mockReturnValue(true);
    expect(await invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .toEqual({ configured: false });
    expect(await invoke('aiProse:setCredential', eventFor(agent.window), 'fixture-key'))
      .toMatchObject({ success: false });
    expect(await invoke('aiProse:setCredential', eventFor(editor.window), ''))
      .toMatchObject({ success: false });
    expect(agent.webContents.send).not.toHaveBeenCalled();

    expect(await invoke('aiProse:setCredential', eventFor(editor.window), 'fixture-key'))
      .toEqual({ success: true });
    expect(agent.webContents.send).toHaveBeenLastCalledWith(
      'aiProse:credentialStatusChanged', { configured: true },
    );
    expect(await invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .toEqual({ configured: true });
    expect(await invoke('aiProse:clearCredential', eventFor(editor.window)))
      .toEqual({ success: true });
    expect(agent.webContents.send).toHaveBeenLastCalledWith(
      'aiProse:credentialStatusChanged', { configured: false },
    );
    expect(agent.webContents.send).toHaveBeenCalledTimes(2);
    expect(await invoke('aiProse:getCredentialStatus', eventFor(agent.window)))
      .toEqual({ configured: false });
    expect(editor.webContents.send).toHaveBeenCalledTimes(2);
    expect(tools.webContents.send).not.toHaveBeenCalled();
  });

  it('rejects subframes and keeps prose provider updates visible to conversation', async () => {
    const provider = { endpoint, defaultModel: 'model' };
    const subframe = eventFor(editor.window, { frameTreeNodeId: 999 } as Electron.WebFrameMain);
    expect(await invoke('aiProse:configureProvider', subframe, provider)).toMatchObject({ success: false });
    expect(await invoke('projectAgent:openWindow', subframe)).toEqual({ success: false });
    expect(await invoke('collaborationServer:start', subframe, { projectId: 'p' })).toMatchObject({ success: false });
    expect(await invoke('aiProse:configureProvider', eventFor(editor.window), provider)).toEqual({ success: true });
    const completion = vi.spyOn(aiProvider, 'completeAiConversationRequest').mockResolvedValue(response);
    expect(await invoke('aiConversation:complete', eventFor(agent.window), conversationRequest('agent'))).toMatchObject({ status: 'error', code: 'configuration' });
    expect(await invoke('aiConversation:complete', subframe, conversationRequest('subframe'))).toMatchObject({ status: 'error', code: 'configuration' });
    expect(await invoke('aiConversation:complete', eventFor(tools.window), conversationRequest('tools'))).toEqual({ status: 'ok', response });
    const nextEndpoint = 'https://next.example.test/v1';
    await invoke('aiProse:configureProvider', eventFor(editor.window), { ...provider, endpoint: nextEndpoint });
    expect(await invoke('aiConversation:complete', eventFor(editor.window), conversationRequest('old'))).toMatchObject({ status: 'error', code: 'configuration' });
    expect(await invoke('aiConversation:complete', eventFor(editor.window), conversationRequest('new', nextEndpoint))).toEqual({ status: 'ok', response });
    expect(completion).toHaveBeenCalledTimes(2);
  });

  it.each(['did-navigate', 'render-process-gone', 'destroyed'])('aborts conversation requests on %s', async (eventName) => {
    await invoke('aiProse:configureProvider', eventFor(editor.window), { endpoint, defaultModel: 'model' });
    ipc.aiConversation.wireWebContentsLifetime(editor.webContents as unknown as WebContents);
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const providerStarted = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(aiProvider, 'completeAiConversationRequest').mockImplementation((_request, options) => {
      signal = options.signal;
      started();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const result = invoke('aiConversation:complete', eventFor(editor.window), conversationRequest('pending'));
    await providerStarted;
    expect(await invoke('aiConversation:cancel', eventFor(tools.window), 'pending')).toBe('notFound');
    expect(signal?.aborted).toBe(false);
    editor.webContents.emit(eventName);
    expect(signal?.aborted).toBe(true);
    expect(await result).toMatchObject({ status: 'error' });
  });

  it('delegates development restart and application shutdown to their original owners', async () => {
    expect(await invoke('app:restart')).toEqual({ success: true });
    expect(loadRenderer).toHaveBeenCalledWith(editor.window);
    expect(editor.webContents.reloadIgnoringCache).toHaveBeenCalledOnce();
    const stopVoice = vi.spyOn(gptSovits, 'stopGptSovitsProcess').mockReturnValue({ success: true, state: 'stopped', logs: [] });
    const clearSessions = vi.spyOn(voiceAuthoring, 'clearAllVoiceSessionsSync').mockImplementation(() => {});
    const stopCollaboration = vi.spyOn(EmbeddedCollaborationServer.prototype, 'stop').mockResolvedValue();
    ipc.beforeQuit();
    expect(stopVoice).toHaveBeenCalledWith('Stopping GPT-SoVITS API before app quit.');
    expect(clearSessions).toHaveBeenCalledOnce();
    expect(stopCollaboration).toHaveBeenCalledOnce();
  });
});

describe('project Agent image supplement relay', () => {
  const image = { name: 'ref.png', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]), detail: 'auto' as const };

  it('relays image-only messages and returns the editor admission result', async () => {
    const result = invoke('projectAgent:sendSupplement', eventFor(agent.window), 'task-1', '', image);
    expect(editor.webContents.send).toHaveBeenCalledWith('projectAgent:supplement', expect.objectContaining({ taskId: 'task-1', text: '', image }));
    const payload = editor.webContents.send.mock.calls.at(-1)?.[1] as ProjectAgentSupplementRequest;
    await invoke('projectAgent:supplementResult', eventFor(editor.window), { requestId: payload.requestId, ok: false, error: '当前模型不支持图片输入' });
    expect(await result).toEqual({ ok: false, error: '当前模型不支持图片输入' });
  });

  it('rejects invalid images and unavailable editors before reporting success', async () => {
    expect(await invoke('projectAgent:sendSupplement', eventFor(agent.window), 'task-1', '', { ...image, mimeType: 'text/plain' })).toMatchObject({ ok: false });
    expect(await invoke('projectAgent:sendSupplement', eventFor(agent.window), 'task-1', '', { ...image, bytes: new Uint8Array(6 * 1024 * 1024 + 1) })).toMatchObject({ ok: false });
    editor.destroyed.mockReturnValue(true);
    expect(await invoke('projectAgent:sendSupplement', eventFor(agent.window), 'task-1', '', image)).toMatchObject({ ok: false, error: expect.stringContaining('编辑器窗口不可用') });
    expect(editor.webContents.send).not.toHaveBeenCalled();
  });

  it('accepts an image-only start request', async () => {
    expect(await invoke('projectAgent:requestStart', eventFor(agent.window), { taskText: '', image })).toEqual({ ok: true });
    expect(editor.webContents.send).toHaveBeenCalledWith('projectAgent:startRequest', { taskText: '', image });
  });
});
