import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppControlBridgeServer,
  readCliProfileFile,
  syncCliProfileFile,
  writeCliProfileFile,
  type AppControlDispatchResult,
} from '../../electron/appControlBridge';
import {
  APP_CONTROL_BRIDGE_FILENAME,
  type AppControlAction,
  type AppControlBridgeInfo,
} from '../api/types/app-control';
import { discoverCliProfile } from '../services/cli/CliProfileDiscovery';

let userData: string;

beforeEach(async () => {
  userData = await fs.mkdtemp(join(tmpdir(), 'aeon-control-'));
});

afterEach(async () => {
  await fs.rm(userData, { recursive: true, force: true });
});

describe('AppControlBridgeServer', () => {
  const dispatch = vi.fn<(action: AppControlAction, payload: unknown) => Promise<AppControlDispatchResult>>();
  const onQuit = vi.fn();
  let server: AppControlBridgeServer;
  let info: AppControlBridgeInfo;
  let discoveryFilePath: string;
  let url: string;

  beforeEach(async () => {
    dispatch.mockReset().mockImplementation(async (_action, payload) => ({ ok: true, data: payload }));
    onQuit.mockClear();
    discoveryFilePath = join(userData, 'session', APP_CONTROL_BRIDGE_FILENAME);
    server = new AppControlBridgeServer({ discoveryFilePath, headless: true, appVersion: '1.2.3', dispatch, onQuit });
    info = await server.start();
    url = `http://${info.host}:${info.port}`;
  });

  afterEach(async () => {
    await server.stop();
  });

  async function post(body: string, endpoint = '/v1/control', headers: Record<string, string> = {}) {
    const response = await fetch(url + endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, ...headers },
      body,
    });
    const json: unknown = await response.json();
    return { status: response.status, json };
  }

  it('publishes a private discovery file for the listening process and removes it on stop', async () => {
    expect(info).toMatchObject({
      version: 1, pid: process.pid, host: '127.0.0.1', headless: true, appVersion: '1.2.3',
    });
    expect(info.port).toBeGreaterThan(0);
    expect(info.token).toMatch(/^[a-f0-9]{64}$/);
    expect(new Date(info.startedAt).toISOString()).toBe(info.startedAt);
    expect(JSON.parse(await fs.readFile(discoveryFilePath, 'utf8'))).toEqual(info);
    if (process.platform !== 'win32') {
      expect((await fs.stat(discoveryFilePath)).mode & 0o777).toBe(0o600);
    }
    await server.stop();
    await expect(fs.stat(discoveryFilePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fetch(url)).rejects.toThrow();
  });

  it.each(['token', 'pid'])('preserves a discovery file with a different %s', async field => {
    const newer = { ...info, [field]: field === 'pid' ? process.pid + 1 : 'replacement' };
    await fs.writeFile(discoveryFilePath, JSON.stringify(newer));
    await server.stop();
    expect(JSON.parse(await fs.readFile(discoveryFilePath, 'utf8'))).toEqual(newer);
  });

  it('rejects missing or incorrect tokens and Origin headers on both endpoints', async () => {
    const wrong = (info.token[0] === '0' ? '1' : '0') + info.token.slice(1);
    for (const endpoint of ['/v1/control', '/v1/quit']) {
      const body = JSON.stringify({ action: 'status' });
      const missing = await fetch(url + endpoint, { method: 'POST', body });
      expect(missing.status).toBe(401);
      expect(await missing.json()).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      expect(await post(body, endpoint, { Authorization: `Bearer ${wrong}` })).toMatchObject({
        status: 401, json: { ok: false, error: { code: 'unauthorized' } },
      });
      expect(await post(body, endpoint, { Origin: 'null' })).toMatchObject({
        status: 403, json: { ok: false, error: { code: 'forbidden_origin' } },
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
  });

  it('limits both declared and chunked bodies to 1 MiB, including quit requests', async () => {
    const limit = 1024 * 1024;
    const body = JSON.stringify({ action: 'status', payload: {} }).padEnd(limit);
    expect((await post(body)).status).toBe(200);
    expect(await post(body + ' ', '/v1/quit')).toMatchObject({
      status: 413, json: { ok: false, error: { code: 'payload_too_large' } },
    });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request(url + '/v1/control', {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.token}` },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on('error', reject);
      request.write(body);
      request.end(' ');
    });
    expect(status).toBe(413);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(onQuit).not.toHaveBeenCalled();
  });

  it.each(['status', 'open', 'reload', 'snapshot', 'render', 'cancel'])('routes %s with its payload', async action => {
    const payload = { test: [1, 2] };
    expect(await post(JSON.stringify({ action, payload }))).toEqual({
      status: 200, json: { ok: true, action, data: payload },
    });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(action, payload);
  });

  it('rejects malformed JSON and unknown actions before dispatch', async () => {
    expect(await post('{')).toMatchObject({ status: 400, json: { ok: false, error: { code: 'invalid_json' } } });
    for (const input of [null, {}, { action: 'quit' }, { action: 1 }]) {
      expect(await post(JSON.stringify(input))).toMatchObject({
        status: 400, json: { ok: false, error: { code: 'invalid_action' } },
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
  });

  it('preserves structured failures and converts thrown handler errors to JSON', async () => {
    const error = { code: 'busy', message: 'Rendering', details: { activeOperation: 'render' } };
    dispatch.mockResolvedValueOnce({ ok: false, error }).mockRejectedValueOnce(new Error('Lost connection'));
    const body = JSON.stringify({ action: 'reload' });
    expect(await post(body)).toEqual({ status: 409, json: { ok: false, action: 'reload', error } });
    expect(await post(body)).toMatchObject({
      status: 500, json: { ok: false, action: 'reload', error: { code: 'internal_error' } },
    });
  });

  it('acknowledges quit without involving the renderer', async () => {
    expect(await post('', '/v1/quit')).toEqual({
      status: 200, json: { ok: true, action: 'quit', data: { quitting: true } },
    });
    expect(onQuit).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

it('round-trips the current library and mounts through CLI profile discovery', async () => {
  const externalMounts = [{ id: 'art', path: join(userData, 'art') }, { id: 'music-2', path: join(userData, 'music') }];
  const filename = await writeCliProfileFile(userData, externalMounts);
  expect(filename).toBe(join(userData, 'cli-profile.json'));
  const env = { AEON_USER_DATA: userData };
  expect(discoverCliProfile(env)).toEqual({ libraryRoot: userData, externalMounts });
  await writeCliProfileFile(userData, []);
  expect(discoverCliProfile(env)).toEqual({ libraryRoot: userData, externalMounts: [] });
  expect(await fs.readdir(userData)).toEqual(['cli-profile.json']);
});

it('preserves existing cli-profile mounts on non-replacing sync and supports explicit replacement', async () => {
  const game = { id: 'game', path: join(userData, 'game') };
  const extra = { id: 'extra', path: join(userData, 'extra') };
  const env = { AEON_USER_DATA: userData };

  expect(await readCliProfileFile(userData)).toEqual({ status: 'missing', externalMounts: [] });

  await writeCliProfileFile(userData, [game]);
  expect(await readCliProfileFile(userData)).toEqual({
    status: 'ok',
    libraryRoot: userData,
    externalMounts: [game],
  });

  // Cold-start / lock-contended empty sync without replace:true must NOT wipe mounts.
  const preserved = await syncCliProfileFile(userData, []);
  expect(preserved).toMatchObject({ written: false, externalMounts: [game] });
  expect(discoverCliProfile(env)).toEqual({ libraryRoot: userData, externalMounts: [game] });

  // Non-replacing sync with another mount merges without dropping or clobbering existing IDs.
  const merged = await syncCliProfileFile(userData, [
    { id: 'game', path: join(userData, 'stale-game') },
    extra,
  ]);
  expect(merged).toMatchObject({ written: true, externalMounts: [game, extra] });
  expect(discoverCliProfile(env)).toEqual({ libraryRoot: userData, externalMounts: [game, extra] });

  // Explicit post-hydration replacement updates or clears mounts.
  const replaced = await syncCliProfileFile(userData, [], { replace: true, baseline: [game, extra] });
  expect(replaced).toMatchObject({ written: true, externalMounts: [] });
  expect(discoverCliProfile(env)).toEqual({ libraryRoot: userData, externalMounts: [] });
});

it('refuses to overwrite a corrupt cli-profile on non-replacing sync', async () => {
  const filename = join(userData, 'cli-profile.json');
  await fs.writeFile(filename, '{broken-json', 'utf8');
  expect(await readCliProfileFile(userData)).toMatchObject({ status: 'invalid' });
  await expect(syncCliProfileFile(userData, [])).rejects.toThrow(/Invalid JSON/);
  expect(await fs.readFile(filename, 'utf8')).toBe('{broken-json');
});

it('serializes concurrent merges and applies stale editor changes only to edited IDs', async () => {
  const a = { id: 'a', path: join(userData, 'a') };
  const b = { id: 'b', path: join(userData, 'b') };
  const c = { id: 'c', path: join(userData, 'c') };
  await Promise.all([a, b].map(mount => syncCliProfileFile(userData, [mount])));
  const merged = await readCliProfileFile(userData);
  expect(merged).toMatchObject({ externalMounts: expect.arrayContaining([a, b]) });

  const removed = await syncCliProfileFile(userData, [], { replace: true, baseline: [a] });
  expect(removed.externalMounts).toEqual([b]);
  const stale = await syncCliProfileFile(userData, [a, c], { replace: true, baseline: [a] });
  expect(stale.externalMounts).toEqual([b, c]);
  expect((await syncCliProfileFile(userData, [a])).written).toBe(false);
  const restored = await syncCliProfileFile(userData, [a], { replace: true, baseline: [] });
  expect(restored.externalMounts).toEqual([b, c, a]);
});
