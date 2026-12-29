import * as path from 'node:path';
import type {
  AppControlError,
  AppControlOpenRequest,
  AppControlReloadRequest,
  AppControlRenderRequest,
  AppControlSnapshotRequest,
} from '../../api/types/app-control';
import {
  AppControlLaunchError,
  discoverAppControlConnection,
  launchManagedApp,
  sendAppControlQuit,
  sendAppControlRequest,
  type AppControlConnection,
  type AppControlOptions,
  type ManagedApp,
} from './AppControlClient';
import type { AppSubcommand, ParsedCliInvocation } from './CliArgsParser';
import { exitCodeForErrorCode, makeCliError, makeCliSuccess, type CliExecutionOutcome } from './CliProtocol';

type Payload = Readonly<Record<string, unknown>>;

const noOptions = new Set<string>();
const outputOptions = ['out', 'outputPath', 'width', 'height', 'noSubtitles', 'includeSubtitles'];
const snapshotOptions = new Set([...outputOptions, 'at', 'times', 'outputDir', 'scale']);
const renderOptions = new Set([
  ...outputOptions, 'format', 'codec', 'fps', 'start', 'rangeStart', 'end', 'rangeEnd', 'noAudio', 'includeAudio',
  'subtitleOnly', 'subtitleChroma', 'bitrate', 'bitrateMbps', 'crf', 'speed', 'encoder',
]);

export function appOptions(action?: AppSubcommand): ReadonlySet<string> {
  if (action === 'snapshot') return snapshotOptions;
  if (action === 'render') return renderOptions;
  return noOptions;
}

class UsageError extends Error {}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new UsageError(`Expected a non-empty string for --${name}.`);
  }
  return value;
}

function openRequest(invocation: ParsedCliInvocation): AppControlOpenRequest {
  const project = optionalString(invocation.projectDir, 'project');
  if (!project) throw new UsageError('Pass --project <dir> or set AEON_PROJECT_DIR to open a project.');
  return { projectDir: path.resolve(project), sceneRelPath: invocation.sceneRelPath };
}

function numberOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
    throw new UsageError(`Expected a finite number for --${name}.`);
  }
  return parsed;
}

function booleanOption(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new UsageError(`Expected true or false for --${name}.`);
}

function snapshotTimes({ at, times }: Payload): number[] {
  let values = times;
  if (at !== undefined) {
    const groups: unknown[] = Array.isArray(at) ? at : [at];
    values = groups.flatMap(group => {
      if (typeof group !== 'string') throw new UsageError('Expected comma-separated seconds for --at.');
      return group.split(',').map(value => numberOption(value, 'at'));
    });
  }
  if (!Array.isArray(values) || !values.length
    || !values.every((time: unknown): time is number => typeof time === 'number' && Number.isFinite(time) && time >= 0)) {
    throw new UsageError('Pass finite non-negative seconds via --at or a non-empty times array.');
  }
  return values;
}

function frameOptions(payload: Payload) {
  return {
    width: numberOption(payload.width, 'width'),
    height: numberOption(payload.height, 'height'),
    includeSubtitles: booleanOption(payload.noSubtitles, 'no-subtitles')
      ? false : booleanOption(payload.includeSubtitles, 'include-subtitles'),
  };
}

function snapshotRequest(payload: Payload): AppControlSnapshotRequest {
  const times = snapshotTimes(payload);
  const out = optionalString(payload.out, 'out');
  const outputPath = optionalString(payload.outputPath, 'output-path');
  const outputDir = optionalString(payload.outputDir, 'output-dir');
  const destinations = [out, outputPath, outputDir].filter(value => value !== undefined);
  if (destinations.length !== 1) {
    throw new UsageError('Specify exactly one of --out, --output-path or --output-dir.');
  }
  if (outputPath && times.length !== 1) throw new UsageError('Multiple snapshots require a directory.');
  const destination = path.resolve(destinations[0]);
  const file = outputPath !== undefined || (out !== undefined && times.length === 1 && /\.png$/i.test(out));
  return {
    times,
    ...(file ? { outputPath: destination } : { outputDir: destination }),
    ...frameOptions(payload),
    scale: numberOption(payload.scale, 'scale'),
  };
}

function renderRequest(payload: Payload): AppControlRenderRequest {
  const out = optionalString(payload.out ?? payload.outputPath, 'out');
  if (!out) throw new UsageError('Rendering requires --out or --output-path.');
  const { format } = payload;
  if (format !== undefined && format !== 'mp4' && format !== 'mov') {
    throw new UsageError('Expected mp4 or mov for --format.');
  }
  return {
    ...frameOptions(payload),
    outputPath: path.resolve(out),
    format,
    codec: optionalString(payload.codec, 'codec'),
    fps: numberOption(payload.fps, 'fps'),
    rangeStart: numberOption(payload.start ?? payload.rangeStart, 'range-start'),
    rangeEnd: numberOption(payload.end ?? payload.rangeEnd, 'range-end'),
    includeAudio: booleanOption(payload.noAudio, 'no-audio') ? false : booleanOption(payload.includeAudio, 'include-audio'),
    subtitleOnly: booleanOption(payload.subtitleOnly, 'subtitle-only'),
    subtitleChroma: booleanOption(payload.subtitleChroma, 'subtitle-chroma'),
    bitrateMbps: numberOption(payload.bitrate ?? payload.bitrateMbps, 'bitrate-mbps'),
    crf: numberOption(payload.crf, 'crf'),
    speed: optionalString(payload.speed, 'speed'),
    encoder: optionalString(payload.encoder, 'encoder'),
  };
}

function requestFor(action: AppSubcommand, invocation: ParsedCliInvocation, payload: Payload) {
  switch (action) {
    case 'open': return openRequest(invocation);
    case 'reload': return { sceneRelPath: invocation.sceneRelPath } satisfies AppControlReloadRequest;
    case 'snapshot': return snapshotRequest(payload);
    case 'render': return renderRequest(payload);
    default: return {};
  }
}

function controlOptions(flags: ParsedCliInvocation['flags']): AppControlOptions {
  const timeoutMs = numberOption(flags.timeoutMs, 'timeout-ms');
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff)) {
    throw new UsageError('--timeout-ms must be a positive integer up to 2147483647.');
  }
  return {
    controlFile: optionalString(flags.controlFile, 'control-file'),
    controlUrl: optionalString(flags.controlUrl, 'control-url'),
    controlToken: optionalString(flags.controlToken, 'control-token'),
    timeoutMs,
    launch: flags.launch === true,
    headless: flags.headless === true,
    keepAlive: flags.keepAlive === true,
  };
}

export async function runApp(
  invocation: ParsedCliInvocation,
  payload: Payload,
  env: NodeJS.ProcessEnv,
  startedAt: number,
): Promise<CliExecutionOutcome> {
  const fail = (error: AppControlError) => makeCliError('app', error, exitCodeForErrorCode(error.code), startedAt);

  let managed: ManagedApp | undefined;
  try {
    const { subcommand } = invocation;
    if (!subcommand) throw new UsageError('Missing app subcommand.');
    const request = requestFor(subcommand, invocation, payload);
    const options = controlOptions(invocation.flags);
    const found = await discoverAppControlConnection(options, env);
    let connection: AppControlConnection;
    if (found.ok) {
      connection = found.connection;
    } else {
      if (found.code !== 'app_not_running' || !(options.launch || options.headless)) {
        return fail({ code: found.code, message: found.message });
      }
      managed = await launchManagedApp(options, env);
      connection = managed.connection;
      if ((subcommand === 'snapshot' || subcommand === 'render') && invocation.projectDir) {
        const opened = await sendAppControlRequest(connection, 'open', openRequest(invocation), options.timeoutMs);
        if (!opened.ok) return fail(opened.error);
      }
    }
    const result = subcommand === 'quit'
      ? await sendAppControlQuit(connection, options.timeoutMs)
      : await sendAppControlRequest(connection, subcommand, request, options.timeoutMs);
    return result.ok ? makeCliSuccess('app', result.data, startedAt) : fail(result.error);
  } catch (error) {
    if (error instanceof UsageError) return fail({ code: 'invalid_arguments', message: error.message });
    if (error instanceof AppControlLaunchError) return fail({ code: error.code, message: error.message });
    throw error;
  } finally {
    if (managed && invocation.flags.keepAlive !== true) await managed.close(invocation.subcommand === 'quit');
  }
}
