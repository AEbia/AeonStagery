import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppControlBridgeServer, type AppControlDispatchResult } from '../../electron/appControlBridge';
import {
  APP_CONTROL_BRIDGE_FILENAME,
  type AppControlAction,
  type AppControlBridgeInfo,
} from '../api/types/app-control';
import { CLI_EXIT_CONFLICT, CLI_EXIT_FAILURE, CLI_EXIT_OK, CLI_EXIT_USAGE, runAeonCli } from '../services/cli';

describe('aeon app over the local control bridge', () => {
  const dispatch = vi.fn<(action: AppControlAction, payload: unknown) => Promise<AppControlDispatchResult>>();
  const onQuit = vi.fn();
  let server: AppControlBridgeServer;
  let userData: string;
  let discoveryFilePath: string;
  let info: AppControlBridgeInfo;

  beforeEach(async () => {
    userData = await fs.mkdtemp(path.join(os.tmpdir(), 'aeon-cli-control-'));
    discoveryFilePath = path.join(userData, APP_CONTROL_BRIDGE_FILENAME);
    dispatch.mockReset().mockImplementation(async (action, payload) => ({ ok: true, data: { action, payload } }));
    onQuit.mockClear();
    server = new AppControlBridgeServer({ discoveryFilePath, headless: true, appVersion: '1', dispatch, onQuit });
    info = await server.start();
  });

  afterEach(async () => {
    await server.stop();
    await fs.rm(userData, { recursive: true, force: true });
  });

  async function app(args: string[], env: NodeJS.ProcessEnv = { AEON_USER_DATA: userData }) {
    return (await runAeonCli(['app', ...args], { env })).outcome;
  }

  it('discovers a running editor in userData and returns its status', async () => {
    const status = { ready: true, busy: false, headless: info.headless };
    dispatch.mockResolvedValueOnce({ ok: true, data: status });
    expect(await app(['status'])).toMatchObject({
      exitCode: CLI_EXIT_OK, envelope: { ok: true, command: 'app', data: status },
    });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('status', {});
  });

  it('rejects a stale PID before contacting the port and reports a missing discovery file', async () => {
    await fs.writeFile(discoveryFilePath, JSON.stringify({ ...info, pid: 0x7fffffff }));
    const failure = { exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'app_not_running' } } };
    expect(await app(['status'])).toMatchObject(failure);
    expect(await app(['status', '--control-file', path.join(userData, 'absent.json')])).toMatchObject(failure);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('rejects malformed discovery data and never launches over an invalid file', async () => {
    for (const invalid of [{ version: 2 }, { host: '0.0.0.0' }, { port: 65536 }, { token: '' }, { pid: -1 }]) {
      await fs.writeFile(discoveryFilePath, JSON.stringify({ ...info, ...invalid }));
      const result = await app(['status', '--launch'], { AEON_USER_DATA: userData, AEON_ELECTRON_BIN: 'must-not-run' });
      expect(result).toMatchObject({
        exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'invalid_control_file' } },
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('prefers explicit credentials over discovery and forwards authorization and conflict errors', async () => {
    const url = `http://127.0.0.1:${info.port}`;
    const rejected = await app(['status', '--control-url', url, '--control-token', 'incorrect']);
    expect(rejected).toMatchObject({
      exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'unauthorized' } },
    });
    expect(dispatch).not.toHaveBeenCalled();
    const error = { code: 'busy', message: 'Rendering', details: { activeOperation: 'render' } };
    dispatch.mockResolvedValueOnce({ ok: false, error });
    expect(await app(['reload'], {
      AEON_CONTROL_URL: url, AEON_CONTROL_TOKEN: info.token, AEON_CONTROL_BRIDGE_FILE: 'missing.json',
    })).toMatchObject({ exitCode: CLI_EXIT_CONFLICT, envelope: { ok: false, error } });
  });

  it('opens an absolute project path, reloads a scene, cancels and quits via the dedicated endpoint', async () => {
    expect((await app(['open'])).exitCode).toBe(CLI_EXIT_USAGE);
    const sceneRelPath = 'scenes/second.json';
    expect((await app(['open', '--project', 'demo', '--scene', sceneRelPath])).exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('open', { projectDir: path.resolve('demo'), sceneRelPath });
    const env = { AEON_CONTROL_BRIDGE_FILE: discoveryFilePath, AEON_PROJECT_DIR: 'other' };
    expect((await app(['open'], env)).exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('open', { projectDir: path.resolve('other') });
    expect((await app(['reload', '--scene', sceneRelPath], env)).exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('reload', { sceneRelPath });
    expect((await app(['cancel', '--control-file', discoveryFilePath], {})).exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('cancel', {});
    expect(await app(['quit'])).toMatchObject({
      exitCode: CLI_EXIT_OK, envelope: { ok: true, data: { quitting: true } },
    });
    expect(onQuit).toHaveBeenCalledOnce();
  });

  it('selects a PNG file for one snapshot and a directory for multiple times, in input order', async () => {
    const single = await app(['snapshot', '--at', '0.5', '--out', 'frame.PNG', '--scale', '1.5', '--no-subtitles']);
    expect(single.exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('snapshot', {
      times: [0.5], outputPath: path.resolve('frame.PNG'), scale: 1.5, includeSubtitles: false,
    });

    const multi = await app(['snapshot', '--at', '0,2.5', '--at=3', '--out', 'frames.png',
      '--width', '320', '--height', '180', '--include-subtitles', 'true']);
    expect(multi.exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('snapshot', {
      times: [0, 2.5, 3], outputDir: path.resolve('frames.png'), width: 320, height: 180, includeSubtitles: true,
    });
  });

  it('accepts snapshot times from JSON and respects explicit output destinations', async () => {
    const env = { AEON_USER_DATA: userData };
    const result = await runAeonCli(['app', 'snapshot', '--input', '-', '--output-dir', 'frames.png'], {
      env, readStdin: async () => '{"times":[0]}',
    });
    expect(result.outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('snapshot', { times: [0], outputDir: path.resolve('frames.png') });
    expect((await app(['snapshot', '--payload', '{"times":[2.5]}', '--output-path', 'shot'])).exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('snapshot', { times: [2.5], outputPath: path.resolve('shot') });
  });

  it('sends only the typed render options, including range, encoding and media switches', async () => {
    const outcome = await app(['render', '--out', 'result.mov', '--format', 'mov', '--codec', 'prores',
      '--fps', '23.976', '--width', '1280', '--height', '720', '--start', '0', '--end', '4.5',
      '--no-audio', '--include-subtitles', 'true', '--subtitle-only', '--bitrate', '24',
      '--speed', 'quality', '--encoder', 'prores_ks']);
    expect(outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('render', {
      outputPath: path.resolve('result.mov'), format: 'mov', codec: 'prores', fps: 23.976, width: 1280, height: 720,
      rangeStart: 0, rangeEnd: 4.5, includeAudio: false, includeSubtitles: true, subtitleOnly: true,
      bitrateMbps: 24, speed: 'quality', encoder: 'prores_ks',
    });

    expect((await app(['render', '--output-path', 'movie.mp4', '--range-start', '3', '--range-end', '10',
      '--include-audio', 'false', '--no-subtitles', '--crf', '18', '--subtitle-chroma'])).exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenLastCalledWith('render', {
      outputPath: path.resolve('movie.mp4'), rangeStart: 3, rangeEnd: 10, includeAudio: false,
      includeSubtitles: false, crf: 18, subtitleChroma: true,
    });
  });

  it('does not launch, open a project, or quit when a running instance is available', async () => {
    const outcome = await app(['snapshot', '--headless', '--project', 'other', '--at', '0', '--out', 'frames',
      '--timeout-ms', '1000'], { AEON_USER_DATA: userData, AEON_ELECTRON_BIN: 'must-not-run' });
    expect(outcome.exitCode).toBe(CLI_EXIT_OK);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('snapshot', { times: [0], outputDir: path.resolve('frames') });
    expect(onQuit).not.toHaveBeenCalled();
  });

  it('bounds a slow request and reports a timeout in the CLI envelope', async () => {
    dispatch.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return { ok: true, data: {} };
    });
    expect(await app(['status', '--timeout-ms', '20'])).toMatchObject({
      exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'app_timeout' } },
    });
  });

  it('reports a disconnected endpoint and a failed launch without disclosing credentials', async () => {
    await server.stop();
    const result = await app(['status', '--control-url', `http://127.0.0.1:${info.port}`, '--control-token', info.token]);
    expect(result).toMatchObject({
      exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'app_connection_failed' } },
    });
    expect(JSON.stringify(result)).not.toContain(info.token);
    expect(await app(['status', '--launch'], {
      AEON_USER_DATA: userData, AEON_ELECTRON_BIN: path.join(userData, 'absent-electron'),
    })).toMatchObject({ exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'app_launch_failed' } } });
  });

  const editor = path.resolve('src/__tests__/fixtures/AppControlEditor.ts');

  it.skipIf(process.platform === 'win32')('waits for a headless editor, opens the selected scene and closes its temporary bridge', async () => {
    await server.stop();
    const result = await app(['snapshot', '--headless', '--project', 'demo', '--scene', 'main.json',
      '--at', '1', '--out', 'frame.png', '--timeout-ms', '3000'], {
      AEON_USER_DATA: userData, AEON_ELECTRON_BIN: editor, DISPLAY: ':1',
    });
    expect(result).toMatchObject({
      exitCode: CLI_EXIT_OK, envelope: { ok: true, data: {
        action: 'snapshot', headless: true, project: { projectDir: path.resolve('demo'), sceneRelPath: 'main.json' },
        payload: { times: [1], outputPath: path.resolve('frame.png') },
      } },
    });
    if (!result.envelope.ok) return;
    const { discoveryFilePath: temporaryFile } = result.envelope.data as { discoveryFilePath: string };
    expect(temporaryFile).not.toBe(discoveryFilePath);
    await expect(fs.stat(path.dirname(temporaryFile))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('quits on open failure and leaves an explicitly kept editor reachable', async () => {
    await server.stop();
    const env = { AEON_USER_DATA: userData, AEON_ELECTRON_BIN: editor };
    const args = ['render', '--launch', '--project', 'demo', '--out', 'video.mp4', '--timeout-ms', '3000'];
    const file = path.join(userData, 'custom.json');
    expect(await app([...args, '--control-file', file], { ...env, FAIL_OPEN: '1' })).toMatchObject({
      exitCode: CLI_EXIT_FAILURE, envelope: { ok: false, error: { code: 'open_failed' } },
    });
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

    try {
      expect(await app([...args, '--keep-alive'], env)).toMatchObject({
        exitCode: CLI_EXIT_OK, envelope: { ok: true, data: {
          action: 'render', headless: false, project: { projectDir: path.resolve('demo') }, discoveryFilePath,
        } },
      });
      expect(await app(['status'], env)).toMatchObject({
        exitCode: CLI_EXIT_OK, envelope: { ok: true, data: { ready: true } },
      });
    } finally {
      await app(['quit'], env);
    }
  });

  it.each([
    [], ['unknown'], ['status', 'extra'], ['status', '--width', '5'], ['status', '--timeout-ms', '0'],
    ['status', '--payload', '{"launch":true}'], ['open', '--control-url', 'http://127.0.0.1:1', '--project', 'demo'],
    ['snapshot', '--at', '-1', '--out', 'dest'], ['snapshot', '--at', '0,,1', '--out', 'dest'],
    ['snapshot', '--at', 'NaN', '--out', 'dest'], ['snapshot', '--at', '1,2', '--output-path', 'file.png'],
    ['snapshot', '--payload', '{"times":["1"]}', '--out', 'dest'], ['render', '--out', 'dest', '--format', 'avi'],
    ['render', '--out', 'dest', '--include-audio', 'maybe'], ['render', '--fps', '30'],
  ].map(args => ({ args })))('rejects invalid app arguments $args before dispatch', async ({ args }) => {
    expect((await app(args)).exitCode).toBe(CLI_EXIT_USAGE);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
