import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { lock } from 'proper-lockfile';
import * as http from 'node:http';
import * as path from 'node:path';
import {
  APP_CONTROL_ACTIONS,
  type AppControlAction,
  type AppControlBridgeInfo,
  type AppControlError,
  type AppControlResponse,
  type CliProfileSyncOptions,
} from '../src/api/types/app-control';
import { MOUNT_ID_PATTERN, type ExternalLibraryMount } from '../src/api/types/project';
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

export type CliProfileReadResult =
  | { readonly status: 'ok'; readonly externalMounts: ExternalLibraryMount[]; readonly libraryRoot?: string; readonly deletedMountIds?: string[] }
  | { readonly status: 'missing'; readonly externalMounts: [] }
  | { readonly status: 'invalid'; readonly error: string };

export interface SyncCliProfileResult {
  readonly filename: string;
  readonly externalMounts: ExternalLibraryMount[];
  readonly written: boolean;
}

function normalizeExternalMounts(mounts: readonly ExternalLibraryMount[]): ExternalLibraryMount[] {
  const byId = new Map<string, ExternalLibraryMount>();
  for (const mount of mounts) {
    const id = mount.id.trim();
    const mountPath = mount.path.trim();
    if (MOUNT_ID_PATTERN.test(id) && mountPath) {
      byId.set(id, { id, path: mountPath });
    }
  }
  return [...byId.values()];
}

function profileFilename(userDataDir: string, explicitProfilePath?: string): string {
  const explicit = explicitProfilePath?.trim();
  return explicit ? path.resolve(explicit) : path.join(userDataDir, CLI_PROFILE_FILENAME);
}

export async function readCliProfileFile(
  userDataDir: string,
  explicitProfilePath?: string,
): Promise<CliProfileReadResult> {
  const filename = profileFilename(userDataDir, explicitProfilePath);
  let raw: string;
  try {
    raw = await fs.readFile(filename, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return { status: 'missing', externalMounts: [] };
    }
    return {
      status: 'invalid',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { status: 'invalid', error: `Invalid JSON in CLI profile ${filename}.` };
  }
  if (!isRecord(data) || data.version !== 1) {
    return { status: 'invalid', error: `Unsupported CLI profile format in ${filename}.` };
  }
  if (data.externalMounts !== undefined && !Array.isArray(data.externalMounts)) {
    return { status: 'invalid', error: `Invalid externalMounts field in CLI profile ${filename}.` };
  }

  const deletedMountIds = Array.isArray(data.deletedMountIds)
    ? data.deletedMountIds.filter((id): id is string => typeof id === 'string' && MOUNT_ID_PATTERN.test(id))
    : [];
  const parsedMounts: ExternalLibraryMount[] = [];
  if (Array.isArray(data.externalMounts)) {
    for (const item of data.externalMounts) {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.path !== 'string') continue;
      parsedMounts.push({ id: item.id, path: item.path });
    }
  }
  const externalMounts = normalizeExternalMounts(parsedMounts);
  const libraryRoot = typeof data.libraryRoot === 'string' && data.libraryRoot.trim()
    ? data.libraryRoot.trim()
    : undefined;
  return {
    status: 'ok',
    externalMounts,
    ...(deletedMountIds.length ? { deletedMountIds } : {}),
    ...(libraryRoot ? { libraryRoot } : {}),
  };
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
    externalMounts: normalizeExternalMounts(externalMounts),
  };
  await writePrivateJson(filename, profile);
  return filename;
}

export async function syncCliProfileFile(
  userDataDir: string,
  externalMounts: readonly ExternalLibraryMount[],
  options: CliProfileSyncOptions = {},
  explicitProfilePath?: string,
): Promise<SyncCliProfileResult> {
  const filename = profileFilename(userDataDir, explicitProfilePath);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  // Separate Electron main processes can share a profile, including its first creation.
  const release = await lock(filename, {
    realpath: false,
    retries: { retries: 60, minTimeout: 20, maxTimeout: 250, randomize: true },
  });
  try {
    const existing = await readCliProfileFile(userDataDir, explicitProfilePath);
    if (existing.status === 'invalid') throw new Error(existing.error);

    const incoming = normalizeExternalMounts(externalMounts);
    const current = new Map(existing.externalMounts.map(mount => [mount.id, mount]));
    const deleted = new Set(existing.status === 'ok' ? existing.deletedMountIds : []);
    if (options.replace) {
      const before = new Map(options.baseline.map(mount => [mount.id, mount.path]));
      const ids = new Set(incoming.map(mount => mount.id));
      for (const id of before.keys()) {
        if (!ids.has(id)) {
          current.delete(id);
          deleted.add(id);
        }
      }
      for (const mount of incoming) {
        if (before.get(mount.id) !== mount.path) {
          current.set(mount.id, mount);
          deleted.delete(mount.id);
        }
      }
    } else {
      // Old origins may still cache mounts removed by an explicit edit.
      for (const mount of incoming) {
        if (!current.has(mount.id) && !deleted.has(mount.id)) current.set(mount.id, mount);
      }
    }

    const next = [...current.values()];
    if (existing.status === 'ok'
      && JSON.stringify(next) === JSON.stringify(existing.externalMounts)
      && JSON.stringify([...deleted]) === JSON.stringify(existing.deletedMountIds ?? [])) {
      return { filename, externalMounts: next, written: false };
    }
    const libraryRoot = explicitProfilePath?.trim() && existing.status === 'ok'
      ? existing.libraryRoot : userDataDir;
    const profile: CliProfileData = {
      version: 1,
      updatedAt: new Date().toISOString(),
      ...(libraryRoot ? { libraryRoot } : {}),
      externalMounts: next,
      ...(deleted.size ? { deletedMountIds: [...deleted] } : {}),
    };
    await writePrivateJson(filename, profile);
    return { filename, externalMounts: next, written: true };
  } finally {
    await release();
  }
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
