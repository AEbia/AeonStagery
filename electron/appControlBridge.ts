import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import {
  APP_CONTROL_ACTIONS,
  type AppControlAction,
  type AppControlBridgeInfo,
  type AppControlError,
  type AppControlResponse,
} from '../src/api/types/app-control';
import type { ExternalLibraryMount } from '../src/api/types/project';
import { CLI_PROFILE_FILENAME, type CliProfileData } from '../src/services/cli/CliProfileDiscovery';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;

export type AppControlDispatchResult =
  | { ok: true; data: unknown }
  | { ok: false; error: AppControlError };

interface AppControlBridgeOptions {
  discoveryFilePath: string;
  headless: boolean;
  appVersion: string;
  port?: number;
  dispatch: (action: AppControlAction, payload: unknown) => Promise<AppControlDispatchResult>;
  onQuit?: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function writePrivateJson(filename: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, filename);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

export async function writeCliProfileFile(
  userDataDir: string,
  externalMounts: readonly ExternalLibraryMount[],
): Promise<string> {
  const filename = path.join(userDataDir, CLI_PROFILE_FILENAME);
  const profile: CliProfileData = {
    version: 1,
    updatedAt: new Date().toISOString(),
    libraryRoot: userDataDir,
    externalMounts: externalMounts.map(({ id, path }) => ({ id, path })),
  };
  await writePrivateJson(filename, profile);
  return filename;
}

async function removeOwnedDiscoveryFile(filename: string, info: AppControlBridgeInfo): Promise<void> {
  let current: unknown;
  try {
    current = JSON.parse(await fs.readFile(filename, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || (isRecord(error) && error.code === 'ENOENT')) return;
    throw error;
  }
  if (isRecord(current) && current.pid === info.pid && current.token === info.token) {
    await fs.rm(filename, { force: true });
  }
}

function statusForError(code: string): number {
  switch (code) {
    case 'invalid_request':
    case 'invalid_payload':
    case 'invalid_argument':
    case 'validation_error': return 400;
    case 'not_found':
    case 'project_not_found':
    case 'scene_not_found': return 404;
    case 'busy':
    case 'conflict':
    case 'no_project':
    case 'cancelled': return 409;
    case 'renderer_not_ready':
    case 'renderer_unavailable': return 503;
    case 'renderer_timeout': return 504;
    default: return 500;
  }
}

function sendJson(
  response: http.ServerResponse,
  status: number,
  body: AppControlResponse | { ok: true; action: 'quit'; data: { quitting: true } },
): void {
  const json = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(json);
}

function sendError(response: http.ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { ok: false, error: { code, message } });
}

async function drainUpTo(request: http.IncomingMessage, maxBytes: number): Promise<boolean> {
  if (request.readableEnded) return true;
  let drained = 0;
  const chunks: AsyncIterable<Buffer> = request.iterator({ destroyOnReturn: false });
  for await (const chunk of chunks) {
    drained += chunk.length;
    if (drained > maxBytes) return false;
  }
  return true;
}

async function readBody(request: http.IncomingMessage): Promise<string | null> {
  const declaredLength = Number(request.headers['content-length']);
  if (declaredLength > MAX_BODY_BYTES) {
    if (declaredLength <= MAX_BODY_BYTES * 2) {
      await drainUpTo(request, MAX_BODY_BYTES * 2);
    }
    return null;
  }
  const buffers: Buffer[] = [];
  let size = 0;
  // Keep the socket writable for a 413 even if the client streams a chunked body.
  const chunks: AsyncIterable<Buffer> = request.iterator({ destroyOnReturn: false });
  for await (const chunk of chunks) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      await drainUpTo(request, MAX_BODY_BYTES);
      return null;
    }
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, size).toString('utf8');
}

interface RunningBridge {
  server: http.Server;
  info: AppControlBridgeInfo;
}

export class AppControlBridgeServer {
  private running?: Promise<RunningBridge>;

  constructor(private readonly options: AppControlBridgeOptions) {}

  async start(): Promise<AppControlBridgeInfo> {
    this.running ??= this.listen().catch(error => {
      this.running = undefined;
      throw error;
    });
    return (await this.running).info;
  }

  private async listen(): Promise<RunningBridge> {
    const token = randomBytes(32).toString('hex');
    const expected = Buffer.from(`Bearer ${token}`);
    const server = http.createServer((request, response) => {
      void this.handleRequest(request, response, expected).catch(() => {
        sendError(response, 500, 'internal_error', 'Failed to process control request.');
      });
    });
    server.listen(this.options.port ?? 0, HOST);
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing control bridge address.');
      const info: AppControlBridgeInfo = {
        version: 1,
        pid: process.pid,
        host: HOST,
        port: address.port,
        token,
        startedAt: new Date().toISOString(),
        headless: this.options.headless,
        appVersion: this.options.appVersion,
      };
      await writePrivateJson(this.options.discoveryFilePath, info);
      return { server, info };
    } catch (error) {
      server.close();
      server.closeAllConnections();
      throw error;
    }
  }

  async stop(): Promise<void> {
    const running = this.running;
    if (!running) return;
    this.running = undefined;
    const instance = await running.catch(() => undefined);
    if (!instance) return;
    const { server, info } = instance;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await removeOwnedDiscoveryFile(this.options.discoveryFilePath, info);
  }

  private async handleRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    expected: Buffer,
  ): Promise<void> {
    if (request.headers.origin !== undefined) {
      response.setHeader('Connection', 'close');
      return sendError(response, 403, 'forbidden_origin', 'Origin headers are not allowed.');
    }
    const authorization = Buffer.from(request.headers.authorization ?? '');
    if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
      response.setHeader('Connection', 'close');
      return sendError(response, 401, 'unauthorized', 'A valid bearer token is required.');
    }

    const body = await readBody(request);
    if (body === null) {
      if (!request.readableEnded) response.setHeader('Connection', 'close');
      return sendError(response, 413, 'payload_too_large', 'Request body exceeds 1 MiB.');
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return sendError(response, 405, 'method_not_allowed', 'Expected POST.');
    }
    if (request.url === '/v1/quit') {
      response.once('finish', () => process.nextTick(() => this.options.onQuit?.()));
      return sendJson(response, 200, { ok: true, action: 'quit', data: { quitting: true } });
    }
    if (request.url !== '/v1/control') {
      return sendError(response, 404, 'not_found', 'Unknown control endpoint.');
    }

    let input: unknown;
    try {
      input = JSON.parse(body);
    } catch {
      return sendError(response, 400, 'invalid_json', 'Expected a JSON request body.');
    }
    const command = isRecord(input) ? input : undefined;
    const action = APP_CONTROL_ACTIONS.find(candidate => candidate === command?.action);
    if (!action) return sendError(response, 400, 'invalid_action', 'Unknown control action.');
    try {
      const result = await this.options.dispatch(action, command?.payload);
      if (result.ok) return sendJson(response, 200, { ok: true, action, data: result.data });
      sendJson(response, statusForError(result.error.code), { ok: false, action, error: result.error });
    } catch (error) {
      sendJson(response, 500, {
        ok: false,
        action,
        error: { code: 'internal_error', message: error instanceof Error ? error.message : 'Control action failed.' },
      });
    }
  }
}
