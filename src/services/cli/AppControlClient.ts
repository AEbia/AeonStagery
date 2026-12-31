import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { json } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  APP_CONTROL_BRIDGE_FILENAME,
  type AppControlAction,
  type AppControlError,
} from '../../api/types/app-control';
import { resolveAeonUserDataDir } from './CliProfileDiscovery';

export interface AppControlConnection {
  readonly url: string;
  readonly token: string;
  readonly pid?: number;
  readonly headless?: boolean;
  readonly discoveryFilePath?: string;
}

type Environment = Readonly<NodeJS.ProcessEnv>;

export interface AppControlOptions {
  readonly controlFile?: string;
  readonly controlUrl?: string;
  readonly controlToken?: string;
  readonly timeoutMs?: number;
  readonly launch?: boolean;
  readonly headless?: boolean;
  readonly keepAlive?: boolean;
}

export type AppControlDiscoveryResult =
  | { ok: true; connection: AppControlConnection }
  | { ok: false; code: 'app_not_running' | 'invalid_control_file' | 'invalid_arguments'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]+$/.test(value);
}

function discoveryPath(options: AppControlOptions, env: Environment): string | undefined {
  const file = options.controlFile ?? env.AEON_CONTROL_BRIDGE_FILE?.trim();
  if (file) return path.resolve(file);
  const userData = resolveAeonUserDataDir(env);
  return userData && path.join(userData, APP_CONTROL_BRIDGE_FILENAME);
}

export async function discoverAppControlConnection(
  options: AppControlOptions = {},
  env: Environment = process.env,
): Promise<AppControlDiscoveryResult> {
  const url = options.controlUrl ?? env.AEON_CONTROL_URL?.trim();
  const token = options.controlToken ?? env.AEON_CONTROL_TOKEN?.trim();
  if (url || token) {
    const parsed = URL.parse(url ?? '');
    if (!parsed || parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
      || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || !isToken(token)) {
      return { ok: false, code: 'invalid_arguments', message: 'Provide a local HTTP --control-url and --control-token together.' };
    }
    return { ok: true, connection: { url: parsed.origin, token } };
  }

  const filename = discoveryPath(options, env);
  if (!filename) {
    return { ok: false, code: 'app_not_running', message: 'Cannot locate the editor. Set --control-file or launch the app.' };
  }
  let info: unknown;
  try {
    info = JSON.parse(await fs.readFile(filename, 'utf8'));
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return { ok: false, code: 'app_not_running', message: `No running editor found at ${filename}. Start AeonStagery or use --launch.` };
    }
    return { ok: false, code: 'invalid_control_file', message: `Cannot read the control bridge file at ${filename}.` };
  }

  if (!isRecord(info) || info.version !== 1 || info.host !== '127.0.0.1'
    || typeof info.port !== 'number' || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535
    || typeof info.pid !== 'number' || !Number.isInteger(info.pid) || info.pid <= 0 || info.pid > 0x7fffffff
    || !isToken(info.token)) {
    return { ok: false, code: 'invalid_control_file', message: `Invalid control bridge information in ${filename}.` };
  }

  try {
    process.kill(info.pid, 0);
  } catch (error) {
    if (isRecord(error) && error.code === 'ESRCH') {
      return { ok: false, code: 'app_not_running', message: `Editor PID ${info.pid} in ${filename} is no longer running.` };
    }
    if (!isRecord(error) || error.code !== 'EPERM') {
      return { ok: false, code: 'invalid_control_file', message: `Cannot verify editor PID ${info.pid} in ${filename}.` };
    }
  }
  return {
    ok: true,
    connection: {
      url: `http://${info.host}:${info.port}`, token: info.token, pid: info.pid, discoveryFilePath: filename,
      ...(typeof info.headless === 'boolean' ? { headless: info.headless } : {}),
    },
  };
}

type BridgeResponse<A> =
  | { ok: true; action: A; data: unknown }
  | { ok: false; action?: A; error: AppControlError };

async function post<A extends AppControlAction | 'quit'>(
  connection: AppControlConnection,
  action: A,
  payload: unknown,
  timeoutMs: number,
): Promise<BridgeResponse<A>> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const endpoint = action === 'quit' ? '/v1/quit' : '/v1/control';
    const body = action === 'quit' ? '' : JSON.stringify({ action, payload });
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = http.request(new URL(endpoint, connection.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
        signal,
      }, resolve);
      request.once('error', reject);
      request.end(body);
    });
    const result: unknown = await json(response);
    if (isRecord(result)) {
      if (response.statusCode === 200 && result.ok === true && result.action === action && 'data' in result) {
        return { ok: true, action, data: result.data };
      }
      const error = result.error;
      if (result.ok === false && isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string') {
        return {
          ok: false,
          ...(result.action === action ? { action } : {}),
          error: {
            code: error.code, message: error.message,
            ...(isRecord(error.details) ? { details: error.details } : {}),
          },
        };
      }
    }
  } catch (error) {
    if (signal.aborted) {
      return { ok: false, error: { code: 'app_timeout', message: `Editor ${action} timed out after ${timeoutMs} ms.` } };
    }
    if (!(error instanceof SyntaxError)) {
      return { ok: false, error: {
        code: 'app_connection_failed',
        message: `Cannot reach the editor for ${action}: ${error instanceof Error ? error.message : String(error)}`,
      } };
    }
  }
  return { ok: false, error: { code: 'invalid_response', message: `Invalid editor response to ${action}.` } };
}

// Allow the renderer's operation-specific timeout to arrive before the HTTP deadline.
function requestTimeout(action: AppControlAction): number {
  const minutes = action === 'render' ? 120 : action === 'snapshot' ? 10 : 1;
  return minutes * 60_000 + 5_000;
}

export function sendAppControlRequest(
  connection: AppControlConnection,
  action: AppControlAction,
  payload: unknown = {},
  timeoutMs = requestTimeout(action),
) {
  return post(connection, action, payload, timeoutMs);
}

export function sendAppControlQuit(connection: AppControlConnection, timeoutMs = 5_000) {
  return post(connection, 'quit', undefined, timeoutMs);
}

export interface ManagedApp {
  readonly connection: AppControlConnection;
  close(quitRequested?: boolean): Promise<void>;
}

export class AppControlLaunchError extends Error {
  constructor(message: string, readonly code = 'app_launch_failed') { super(message); }
}

const appRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));

function electronBinary(env: Environment): string {
  const override = env.AEON_ELECTRON_BIN?.trim();
  if (override) return override;
  try {
    const require = createRequire(import.meta.url);
    const binary: unknown = require(require.resolve('electron'));
    if (typeof binary === 'string' && existsSync(binary)) return binary;
  } catch {
    // Development checkouts may only have the package manager's launcher.
  }
  const launcher = path.join(appRoot, 'node_modules', '.bin', 'electron');
  if (existsSync(launcher)) return launcher;
  throw new AppControlLaunchError('Electron is unavailable. Install Electron or set AEON_ELECTRON_BIN.');
}

function startEditor(options: AppControlOptions, env: Environment, filename: string): ChildProcess {
  const binary = electronBinary(env);
  const args = [appRoot];
  if (options.headless) args.push('--headless');
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env, ...env,
    AEON_CONTROL_BRIDGE_FILE: filename,
  };
  const userData = env.AEON_USER_DATA?.trim() || env.AEON_E2E_USER_DATA?.trim();
  if (userData) childEnv.AEON_E2E_USER_DATA = path.resolve(userData);
  if (existsSync(path.join(appRoot, 'dist', 'index.html'))) childEnv.AEON_E2E_LOAD_DIST = '1';

  let command = binary;
  if (process.platform === 'linux' && options.headless && !env.DISPLAY?.trim()) {
    const check = spawnSync('xvfb-run', ['--help'], { env: childEnv, stdio: 'ignore' });
    if (check.status !== 0) {
      throw new AppControlLaunchError('Headless Linux without DISPLAY requires xvfb-run. Install Xvfb and retry.');
    }
    command = 'xvfb-run';
    args.unshift('--auto-servernum', '--server-args=-screen 0 1920x1080x24', binary);
    childEnv.WAYLAND_DISPLAY = undefined;
    childEnv.ELECTRON_OZONE_PLATFORM_HINT = 'x11';
  }
  return spawn(command, args, { cwd: appRoot, env: childEnv, detached: true, stdio: 'ignore' });
}

function signalEditor(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    // On Unix the detached group includes xvfb-run, Electron and their children.
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ESRCH') throw error;
  }
}

export async function launchManagedApp(
  options: AppControlOptions,
  env: Environment = process.env,
): Promise<ManagedApp> {
  if (!options.launch && !options.headless) {
    throw new AppControlLaunchError('Launching the editor requires --launch or --headless.', 'invalid_arguments');
  }
  const temporaryDir = options.controlFile || options.keepAlive
    ? undefined : await fs.mkdtemp(path.join(os.tmpdir(), 'aeon-app-'));
  const filename = temporaryDir
    ? path.join(temporaryDir, APP_CONTROL_BRIDGE_FILENAME) : discoveryPath(options, env);
  if (!filename) throw new AppControlLaunchError('Cannot locate userData. Set --control-file to keep the editor running.');

  const cleanup = async () => {
    if (temporaryDir) await fs.rm(temporaryDir, { recursive: true, force: true });
  };
  let child: ChildProcess;
  try {
    child = startEditor(options, env, filename);
  } catch (error) {
    await cleanup();
    throw error;
  }

  const exited = new Promise<string>(resolve => {
    child.once('error', error => resolve(error.message));
    child.once('exit', (code, signal) => resolve(`Electron exited during startup (${signal ?? code}).`));
  });
  let connection: AppControlConnection | undefined;
  async function close(quitRequested = false): Promise<void> {
    child.ref();
    const wait = (ms: number) => Promise.race([exited, delay(ms, undefined, { ref: false })]);
    try {
      if (connection && child.exitCode === null && child.signalCode === null) {
        if (!quitRequested) await sendAppControlQuit(connection, 1_000);
        if (await wait(2_000)) return;
      }
      signalEditor(child, 'SIGTERM');
      if (await wait(1_000)) return;
      signalEditor(child, 'SIGKILL');
      await wait(1_000);
    } finally {
      await cleanup();
    }
  }

  try {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    while (Date.now() < deadline) {
      const found = await discoverAppControlConnection({ controlFile: filename }, {});
      if (found.ok) {
        connection = found.connection;
        const remaining = Math.max(1, deadline - Date.now());
        const status = await sendAppControlRequest(connection, 'status', {}, Math.min(remaining, 1_000));
        if (status.ok && isRecord(status.data) && status.data.ready === true) {
          if (options.keepAlive) child.unref();
          return { connection, close };
        }
      }
      const reason = await Promise.race([exited, delay(Math.min(100, Math.max(0, deadline - Date.now())))]);
      if (reason) throw new AppControlLaunchError(reason);
    }
    throw new AppControlLaunchError('Timed out waiting for the editor to become ready.', 'app_timeout');
  } catch (error) {
    await close();
    throw error;
  }
}
