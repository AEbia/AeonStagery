import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentToolResult } from '../../api/types/project-agent';
import { DEFAULT_VIDEO_FORMAT, type ProjectVideoFormat } from '../../api/types/video-format';
import {
  HeadlessProjectWorkspace,
  isHeadlessOpenError,
  type HeadlessOpenError,
} from '../headless/HeadlessProjectWorkspace';
import { buildAgentWriteToolSchemas } from '../project-agent/ProjectAgentWriteSchemas';
import { PROJECT_AGENT_STATEMENT_AUTHORING_REFERENCE } from '../project-agent/StatementAuthoringReference';
import { sceneDocumentCodec, sceneStatementDefinitionRegistry } from '../semantic-scene';
import { createTemplateInitializedScene } from '../template-package';
import { appOptions, runApp } from './CliAppCommand';
import {
  APP_SUBCOMMANDS,
  CLI_COMMANDS,
  parseCliArgs,
  type AppSubcommand,
  type CliCommandName,
  type ParsedCliInvocation,
} from './CliArgsParser';
import {
  CLI_EXIT_FAILURE,
  CLI_EXIT_USAGE,
  exitCodeForErrorCode,
  makeCliError,
  makeCliSuccess,
  type CliExecutionOutcome,
} from './CliProtocol';

export interface CliRunOptions {
  readonly env?: Record<string, string | undefined>;
  readonly readStdin?: () => Promise<string>;
}

const COMMAND_SUMMARIES: Readonly<Record<CliCommandName, string>> = {
  init: 'Create a project with optional templates (repeat --template <id> or --templates <id>), choose the first scene or register another on an existing project (--scene), or update canvas format (--width/--height/--fps).',
  validate: 'Run full schema, semantic, compiler, disk-resource, and Live2D performance validation (--strict exits 1 on errors).',
  compile: 'Compile the scene to runtime timeline actions and return duration, counts, and optional --include-actions.',
  apply: 'Apply one or more semantic authoring operations atomically via --input <file|-> or --payload (supports --dry-run and --expected-revision).',
  catalog: 'Query @mount/template resources, inspect a --reference, or query --character Live2D motion/expression capabilities.',
  schema: 'Print a minimal v5 scene, statement families, transaction operation JSON schema, and concise authoring reference (optional --family).',
  app: 'Control the Electron editor through its local bridge. See appSubcommands for actions and options.',
};

const APP_SUMMARIES: Readonly<Record<AppSubcommand, string>> = {
  status: 'Report readiness, active operation, project and scene.',
  open: 'Open --project <dir> (or AEON_PROJECT_DIR) with an optional --scene <rel>.',
  reload: 'Reload the project scene or select --scene <rel>.',
  snapshot: 'Capture --at <seconds,...> (repeatable) or a JSON times array. --out <path> selects a file for one .png frame, otherwise a directory. Explicit --output-path or --output-dir also work. Options include --width, --height, --scale, --no-subtitles and --include-subtitles <true|false>.',
  render: 'Export to --out or --output-path with optional --format mp4|mov, --codec, --fps, --width, --height, --start/--range-start, --end/--range-end, --no-audio/--include-audio, --no-subtitles/--include-subtitles, --subtitle-only, --subtitle-chroma, --bitrate/--bitrate-mbps or --crf, --speed and --encoder.',
  cancel: 'Cancel the active operation.',
  quit: 'Ask the editor to quit.',
};

const ALLOWED_FLAGS_BY_COMMAND: Readonly<Record<CliCommandName, ReadonlySet<string>>> = {
  init: new Set(['name', 'title', 'sceneId', 'width', 'height', 'fps', 'overwrite', 'noRegister', 'template', 'templates']),
  validate: new Set(['strict']),
  compile: new Set(['includeActions']),
  apply: new Set([]),
  catalog: new Set([
    'character',
    'characterId',
    'purpose',
    'position',
    'model',
    'models',
    'kind',
    'text',
    'offset',
    'limit',
    'reference',
    'capabilityText',
    'capabilityOffset',
    'capabilityLimit',
    'ownerId',
    'outfitId',
    'namespace',
    'pathPrefix',
  ]),
  schema: new Set(['family']),
  app: new Set(['controlFile', 'controlUrl', 'controlToken', 'launch', 'headless', 'keepAlive', 'timeoutMs']),
};

type ParsedValue<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseOptionalNumber(name: string, value: unknown): ParsedValue<number | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, value };
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return { ok: true, value: parsed };
  }
  return { ok: false, error: `Option --${name} must be a finite number, got ${JSON.stringify(value)}` };
}

function parseOptionalInteger(name: string, value: unknown): ParsedValue<number | undefined> {
  const num = parseOptionalNumber(name, value);
  if (!num.ok) return num;
  if (num.value !== undefined && !Number.isInteger(num.value)) {
    return { ok: false, error: `Option --${name} must be an integer, got ${JSON.stringify(value)}` };
  }
  return num;
}

function parseOptionalBoolean(name: string, value: unknown): ParsedValue<boolean | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value === 'boolean') return { ok: true, value };
  if (value === 'true') return { ok: true, value: true };
  if (value === 'false') return { ok: true, value: false };
  return { ok: false, error: `Option --${name} must be a boolean (true/false), got ${JSON.stringify(value)}` };
}

function parseOptionalStringArray(name: string, value: unknown): ParsedValue<string[] | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (Array.isArray(value)) {
    const filtered = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (filtered.length !== value.length) {
      return { ok: false, error: `Option --${name} must contain only non-empty strings` };
    }
    return { ok: true, value: filtered };
  }
  if (typeof value === 'string' && value.length > 0) return { ok: true, value: [value] };
  return { ok: false, error: `Option --${name} must be a non-empty string or string array` };
}

function parseOptionalRecord(
  name: string,
  value: unknown,
): ParsedValue<Record<string, unknown> | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ok: true, value: value as Record<string, unknown> };
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed as Record<string, unknown> };
      }
    } catch {
      return { ok: false, error: `Option --${name} must be a valid JSON object` };
    }
  }
  return { ok: false, error: `Option --${name} must be a JSON object` };
}

function validateCommandFlags(invocation: ParsedCliInvocation): string | null {
  const allowed = ALLOWED_FLAGS_BY_COMMAND[invocation.command];
  for (const key of Object.keys(invocation.flags)) {
    if (!allowed.has(key) && !appOptions(invocation.subcommand).has(key)) {
      return `Unknown option "${cliFlag(key)}" for command "${invocation.command}"`;
    }
  }
  return null;
}

function mapOpenError(
  command: string,
  opened: HeadlessOpenError,
  startedAt: number,
): CliExecutionOutcome<never> {
  return makeCliError(
    command,
    {
      code: opened.code,
      message: opened.message,
      ...(opened.details ? { details: opened.details } : {}),
    },
    exitCodeForErrorCode(opened.code),
    startedAt,
  );
}

function mapToolResult<T>(
  command: string,
  toolOutcome:
    | { readonly ok: true; readonly result: AgentToolResult<T>; readonly dryRun: boolean; readonly sceneRevision: string }
    | {
      readonly ok: false;
      readonly code: 'revision_conflict' | 'scene_not_found' | 'invalid_scene';
      readonly message: string;
      readonly expectedRevision?: string;
      readonly actualRevision?: string;
    },
  startedAt: number,
): CliExecutionOutcome<unknown> {
  if (!toolOutcome.ok) {
    return makeCliError(
      command,
      {
        code: toolOutcome.code,
        message: toolOutcome.message,
        ...(toolOutcome.code === 'revision_conflict' ? { retryable: true } : {}),
        ...(toolOutcome.expectedRevision !== undefined || toolOutcome.actualRevision !== undefined
          ? {
            details: {
              ...(toolOutcome.expectedRevision !== undefined ? { expectedRevision: toolOutcome.expectedRevision } : {}),
              ...(toolOutcome.actualRevision !== undefined ? { actualRevision: toolOutcome.actualRevision } : {}),
            },
          }
          : {}),
      },
      exitCodeForErrorCode(toolOutcome.code),
      startedAt,
    );
  }
  const { result, dryRun, sceneRevision } = toolOutcome;
  if (!result.ok) {
    return makeCliError(
      command,
      {
        code: result.error.code,
        message: result.error.message,
        retryable: result.error.retryable,
        ...(result.error.suggestedAction ? { hint: result.error.suggestedAction } : {}),
        ...(result.error.diagnostics ? { diagnostics: result.error.diagnostics } : {}),
      },
      exitCodeForErrorCode(result.error.code),
      startedAt,
    );
  }
  const responseData = dryRun
    && result.data
    && typeof result.data === 'object'
    && !Array.isArray(result.data)
    && (result.data as Record<string, unknown>).status === 'committed'
    ? { ...(result.data as Record<string, unknown>), status: 'dry_run' }
    : result.data;
  return makeCliSuccess(command, responseData, startedAt, {
    ...(dryRun ? { dryRun: true } : {}),
    sceneRevision,
  });
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadPayload(
  invocation: ParsedCliInvocation,
  readStdin?: () => Promise<string>,
): Promise<{ ok: true; raw?: unknown; merged: Record<string, unknown> } | { ok: false; error: string }> {
  if (invocation.inputSource !== undefined && invocation.inlinePayload !== undefined) {
    return { ok: false, error: 'Cannot specify both --input and --payload; pass only one' };
  }

  let raw: unknown;
  let baseObject: Record<string, unknown> = {};

  if (invocation.inputSource !== undefined) {
    let text: string;
    try {
      text = invocation.inputSource === '-'
        ? (readStdin ? await readStdin() : await readProcessStdin())
        : await fs.readFile(path.resolve(invocation.inputSource), 'utf8');
    } catch (error) {
      return {
        ok: false,
        error: `Failed to read --input "${invocation.inputSource}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    try {
      raw = JSON.parse(text);
    } catch (error) {
      return {
        ok: false,
        error: `--input contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      baseObject = { ...(raw as Record<string, unknown>) };
    } else if (invocation.command !== 'apply') {
      return { ok: false, error: `--input payload for "${invocation.command}" must be a JSON object` };
    }
  }

  if (invocation.inlinePayload !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(invocation.inlinePayload);
    } catch (error) {
      return {
        ok: false,
        error: `--payload contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    raw = parsed;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      baseObject = { ...(parsed as Record<string, unknown>) };
    } else if (invocation.command !== 'apply') {
      return { ok: false, error: `--payload for "${invocation.command}" must be a JSON object` };
    }
  }

  if (invocation.command !== 'apply') {
    const allowed = invocation.command === 'app'
      ? appOptions(invocation.subcommand)
      : ALLOWED_FLAGS_BY_COMMAND[invocation.command];
    for (const key of Object.keys(baseObject)) {
      if (!allowed.has(key)) {
        return { ok: false, error: `Unknown payload key "${key}" for command "${invocation.command}"` };
      }
    }
  }

  return {
    ok: true,
    raw,
    merged: { ...baseObject, ...invocation.flags },
  };
}

function requireProjectDir(
  command: CliCommandName,
  invocation: ParsedCliInvocation,
  startedAt: number,
): { ok: true; projectDir: string } | { ok: false; outcome: CliExecutionOutcome<never> } {
  if (!invocation.projectDir) {
    return {
      ok: false,
      outcome: makeCliError(
        command,
        {
          code: 'invalid_arguments',
          message: 'Project directory is required (pass --project <dir> or set AEON_PROJECT_DIR)',
        },
        CLI_EXIT_USAGE,
        startedAt,
      ),
    };
  }
  return { ok: true, projectDir: invocation.projectDir };
}

async function runInit(
  invocation: ParsedCliInvocation,
  payload: Readonly<Record<string, unknown>>,
  startedAt: number,
): Promise<CliExecutionOutcome<unknown>> {
  const req = requireProjectDir('init', invocation, startedAt);
  if (!req.ok) return req.outcome;

  const projectDir = path.resolve(req.projectDir);
  const projectJsonPath = path.join(projectDir, 'project.json');
  let projectExists = false;
  try {
    await fs.access(projectJsonPath);
    projectExists = true;
  } catch {
    projectExists = false;
  }

  const widthParsed = parseOptionalInteger('width', payload.width);
  if (!widthParsed.ok) {
    return makeCliError('init', { code: 'invalid_arguments', message: widthParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  const heightParsed = parseOptionalInteger('height', payload.height);
  if (!heightParsed.ok) {
    return makeCliError('init', { code: 'invalid_arguments', message: heightParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  const fpsParsed = parseOptionalNumber('fps', payload.fps);
  if (!fpsParsed.ok) {
    return makeCliError('init', { code: 'invalid_arguments', message: fpsParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  const overwriteParsed = parseOptionalBoolean('overwrite', payload.overwrite);
  if (!overwriteParsed.ok) {
    return makeCliError('init', { code: 'invalid_arguments', message: overwriteParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  const noRegisterParsed = parseOptionalBoolean('no-register', payload.noRegister);
  if (!noRegisterParsed.ok) {
    return makeCliError('init', { code: 'invalid_arguments', message: noRegisterParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  let enabledTemplateIds: string[] | undefined;
  for (const key of ['template', 'templates']) {
    const parsed = parseOptionalStringArray(key, payload[key]);
    if (!parsed.ok) {
      return makeCliError('init', { code: 'invalid_arguments', message: parsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    if (parsed.value) {
      enabledTemplateIds = [...(enabledTemplateIds ?? []), ...parsed.value];
    }
  }

  const width = widthParsed.value;
  const height = heightParsed.value;
  const fps = fpsParsed.value;
  const hasVideoFormat = width !== undefined || height !== undefined || fps !== undefined;
  const partialVideoFormat: Partial<ProjectVideoFormat> | undefined = hasVideoFormat
    ? {
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(fps !== undefined ? { fps } : {}),
    }
    : undefined;
  const explicitSceneRelPath = invocation.sceneRelPathExplicit ? invocation.sceneRelPath : undefined;

  if (projectExists) {
    if (explicitSceneRelPath && partialVideoFormat) {
      return makeCliError(
        'init',
        {
          code: 'invalid_arguments',
          message: 'Cannot combine --scene with --width/--height/--fps on an existing project; run init separately for each',
        },
        CLI_EXIT_USAGE,
        startedAt,
      );
    }

    // Existing project + explicit --scene => create and register a new scene
    if (explicitSceneRelPath) {
      const createdScene = await HeadlessProjectWorkspace.createScene({
        projectDir,
        sceneRelPath: explicitSceneRelPath,
        ...(asString(payload.title) ? { title: asString(payload.title) } : {}),
        ...(asString(payload.sceneId) ? { sceneId: asString(payload.sceneId) } : {}),
        overwrite: overwriteParsed.value === true,
        registerInProject: noRegisterParsed.value !== true,
        externalMounts: invocation.mounts,
        ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
      });
      if (!createdScene.ok) {
        return makeCliError(
          'init',
          { code: createdScene.code, message: createdScene.message },
          exitCodeForErrorCode(createdScene.code),
          startedAt,
        );
      }
      return makeCliSuccess('init', { mode: 'scene', ...createdScene }, startedAt, {
        sceneRevision: createdScene.sceneRevision,
      });
    }

    // Existing project + videoFormat => update canvas format (merging with existing format)
    if (partialVideoFormat) {
      const updated = await HeadlessProjectWorkspace.updateVideoFormat({
        projectDir,
        videoFormat: partialVideoFormat,
        externalMounts: invocation.mounts,
        ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
      });
      if (!updated.ok) {
        return makeCliError(
          'init',
          { code: updated.code, message: updated.message },
          exitCodeForErrorCode(updated.code),
          startedAt,
        );
      }
      return makeCliSuccess(
        'init',
        { mode: 'video-format', projectId: updated.project.projectId, videoFormat: updated.videoFormat },
        startedAt,
      );
    }

    return makeCliError(
      'init',
      {
        code: 'project_already_exists',
        message: `Project already exists at "${projectDir}" (pass --scene <rel> to add a scene, or --width/--height/--fps to update video format)`,
      },
      exitCodeForErrorCode('project_already_exists'),
      startedAt,
    );
  }

  const videoFormat: ProjectVideoFormat | undefined = partialVideoFormat
    ? {
      width: partialVideoFormat.width ?? DEFAULT_VIDEO_FORMAT.width,
      height: partialVideoFormat.height ?? DEFAULT_VIDEO_FORMAT.height,
      fps: partialVideoFormat.fps ?? DEFAULT_VIDEO_FORMAT.fps,
    }
    : undefined;

  // Create a new project
  const created = await HeadlessProjectWorkspace.createProject({
    projectDir,
    ...(explicitSceneRelPath ? {
      sceneRelPath: explicitSceneRelPath,
      sceneId: asString(payload.sceneId),
      title: asString(payload.title),
      overwrite: overwriteParsed.value,
    } : {}),
    ...(asString(payload.name) ? { name: asString(payload.name) } : {}),
    ...(videoFormat ? { videoFormat } : {}),
    ...(enabledTemplateIds ? { templates: { enabledTemplateIds } } : {}),
    externalMounts: invocation.mounts,
    ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
  });
  if (!created.ok) {
    return makeCliError(
      'init',
      { code: created.code, message: created.message },
      exitCodeForErrorCode(created.code),
      startedAt,
    );
  }
  return makeCliSuccess('init', { mode: 'project', ...created }, startedAt);
}

async function runValidate(
  invocation: ParsedCliInvocation,
  payload: Readonly<Record<string, unknown>>,
  startedAt: number,
): Promise<CliExecutionOutcome<unknown>> {
  const req = requireProjectDir('validate', invocation, startedAt);
  if (!req.ok) return req.outcome;

  const strictParsed = parseOptionalBoolean('strict', payload.strict);
  if (!strictParsed.ok) {
    return makeCliError('validate', { code: 'invalid_arguments', message: strictParsed.error }, CLI_EXIT_USAGE, startedAt);
  }

  const opened = await HeadlessProjectWorkspace.open({
    projectDir: req.projectDir,
    ...(invocation.sceneRelPath ? { sceneRelPath: invocation.sceneRelPath } : {}),
    externalMounts: invocation.mounts,
    ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
  });
  if (isHeadlessOpenError(opened)) return mapOpenError('validate', opened, startedAt);

  const report = await opened.validateFull();
  if (strictParsed.value === true && !report.valid) {
    return makeCliError(
      'validate',
      {
        code: 'validation_failed',
        message: `Scene validation failed with ${report.errorCount} error(s) and ${report.warningCount} warning(s)`,
        diagnostics: report.diagnostics,
      },
      CLI_EXIT_FAILURE,
      startedAt,
    );
  }
  return makeCliSuccess('validate', report, startedAt, { sceneRevision: report.sceneRevision });
}

async function runCompile(
  invocation: ParsedCliInvocation,
  payload: Readonly<Record<string, unknown>>,
  startedAt: number,
): Promise<CliExecutionOutcome<unknown>> {
  const req = requireProjectDir('compile', invocation, startedAt);
  if (!req.ok) return req.outcome;

  const includeActionsParsed = parseOptionalBoolean('include-actions', payload.includeActions);
  if (!includeActionsParsed.ok) {
    return makeCliError('compile', { code: 'invalid_arguments', message: includeActionsParsed.error }, CLI_EXIT_USAGE, startedAt);
  }

  const opened = await HeadlessProjectWorkspace.open({
    projectDir: req.projectDir,
    ...(invocation.sceneRelPath ? { sceneRelPath: invocation.sceneRelPath } : {}),
    externalMounts: invocation.mounts,
    ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
  });
  if (isHeadlessOpenError(opened)) return mapOpenError('compile', opened, startedAt);

  try {
    const summary = opened.compileSummary(includeActionsParsed.value === true);
    return makeCliSuccess('compile', summary, startedAt, { sceneRevision: opened.sceneRevision });
  } catch (error) {
    return makeCliError(
      'compile',
      { code: 'compile_failed', message: error instanceof Error ? error.message : String(error) },
      CLI_EXIT_FAILURE,
      startedAt,
    );
  }
}

async function runApply(
  invocation: ParsedCliInvocation,
  raw: unknown,
  payload: Readonly<Record<string, unknown>>,
  startedAt: number,
): Promise<CliExecutionOutcome<unknown>> {
  const req = requireProjectDir('apply', invocation, startedAt);
  if (!req.ok) return req.outcome;

  // Normalize flexible agent input:
  // - Array of operations: [...]
  // - Single operation object with "kind": { kind: "insertStatement", ... }
  // - Standard transaction object: { version?: 1, operations: [...] }
  let txArgs: Record<string, unknown>;
  if (Array.isArray(raw)) {
    txArgs = { version: 1, operations: raw };
  } else if (typeof payload.kind === 'string' && !Array.isArray(payload.operations)) {
    txArgs = { version: 1, operations: [payload] };
  } else if (Array.isArray(payload.operations)) {
    txArgs = { version: 1, ...payload };
  } else {
    return makeCliError(
      'apply',
      {
        code: 'invalid_arguments',
        message: 'Provide authoring operations via --input <file|-> or --payload (array, single { kind, ... }, or { operations: [...] })',
      },
      CLI_EXIT_USAGE,
      startedAt,
    );
  }

  const opened = await HeadlessProjectWorkspace.open({
    projectDir: req.projectDir,
    ...(invocation.sceneRelPath ? { sceneRelPath: invocation.sceneRelPath } : {}),
    externalMounts: invocation.mounts,
    ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
  });
  if (isHeadlessOpenError(opened)) return mapOpenError('apply', opened, startedAt);

  const outcome = await opened.dispatchTool('applyAuthoringTransaction', txArgs, {
    dryRun: invocation.dryRun,
    ...(invocation.expectedRevision ? { expectedRevision: invocation.expectedRevision } : {}),
  });
  return mapToolResult('apply', outcome, startedAt);
}

async function runCatalog(
  invocation: ParsedCliInvocation,
  payload: Readonly<Record<string, unknown>>,
  startedAt: number,
): Promise<CliExecutionOutcome<unknown>> {
  const req = requireProjectDir('catalog', invocation, startedAt);
  if (!req.ok) return req.outcome;

  const opened = await HeadlessProjectWorkspace.open({
    projectDir: req.projectDir,
    ...(invocation.sceneRelPath ? { sceneRelPath: invocation.sceneRelPath } : {}),
    externalMounts: invocation.mounts,
    ...(invocation.libraryRoot ? { libraryRoot: invocation.libraryRoot } : {}),
  });
  if (isHeadlessOpenError(opened)) return mapOpenError('catalog', opened, startedAt);

  const characterId = asString(payload.character) ?? asString(payload.characterId);
  if (characterId) {
    const positionParsed = parseOptionalRecord('position', payload.position);
    if (!positionParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: positionParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const modelParsed = parseOptionalStringArray('model', payload.model);
    if (!modelParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: modelParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const modelsParsed = parseOptionalStringArray('models', payload.models);
    if (!modelsParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: modelsParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const offsetParsed = parseOptionalInteger('offset', payload.offset);
    if (!offsetParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: offsetParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const limitParsed = parseOptionalInteger('limit', payload.limit);
    if (!limitParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: limitParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const combinedModels = modelParsed.value || modelsParsed.value
      ? [...(modelParsed.value ?? []), ...(modelsParsed.value ?? [])]
      : undefined;
    const args: Record<string, unknown> = {
      characterId,
      ...(asString(payload.purpose) ? { purpose: asString(payload.purpose) } : {}),
      ...(positionParsed.value ? { position: positionParsed.value } : {}),
      ...(combinedModels ? { models: combinedModels } : {}),
      ...(asString(payload.kind) ? { kind: asString(payload.kind) } : {}),
      ...(asString(payload.text) ? { text: asString(payload.text) } : {}),
      ...(offsetParsed.value !== undefined ? { offset: offsetParsed.value } : {}),
      ...(limitParsed.value !== undefined ? { limit: limitParsed.value } : {}),
    };
    const outcome = await opened.dispatchTool('searchCharacterCapabilities', args);
    return mapToolResult('catalog', outcome, startedAt);
  }

  const reference = asString(payload.reference);
  if (reference) {
    const capOffsetParsed = parseOptionalInteger('capability-offset', payload.capabilityOffset);
    if (!capOffsetParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: capOffsetParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const capLimitParsed = parseOptionalInteger('capability-limit', payload.capabilityLimit);
    if (!capLimitParsed.ok) {
      return makeCliError('catalog', { code: 'invalid_arguments', message: capLimitParsed.error }, CLI_EXIT_USAGE, startedAt);
    }
    const args: Record<string, unknown> = {
      reference,
      ...(asString(payload.capabilityText) ? { capabilityText: asString(payload.capabilityText) } : {}),
      ...(capOffsetParsed.value !== undefined ? { capabilityOffset: capOffsetParsed.value } : {}),
      ...(capLimitParsed.value !== undefined ? { capabilityLimit: capLimitParsed.value } : {}),
    };
    const outcome = await opened.dispatchTool('inspectResource', args);
    return mapToolResult('catalog', outcome, startedAt);
  }

  const offsetParsed = parseOptionalInteger('offset', payload.offset);
  if (!offsetParsed.ok) {
    return makeCliError('catalog', { code: 'invalid_arguments', message: offsetParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  const limitParsed = parseOptionalInteger('limit', payload.limit);
  if (!limitParsed.ok) {
    return makeCliError('catalog', { code: 'invalid_arguments', message: limitParsed.error }, CLI_EXIT_USAGE, startedAt);
  }
  const args: Record<string, unknown> = {
    ...(asString(payload.kind) ? { kind: asString(payload.kind) } : {}),
    ...(asString(payload.text) ? { text: asString(payload.text) } : {}),
    ...(asString(payload.ownerId) ? { ownerId: asString(payload.ownerId) } : {}),
    ...(asString(payload.outfitId) ? { outfitId: asString(payload.outfitId) } : {}),
    ...(asString(payload.namespace) ? { namespace: asString(payload.namespace) } : {}),
    ...(typeof payload.pathPrefix === 'string' ? { pathPrefix: payload.pathPrefix } : {}),
    ...(offsetParsed.value !== undefined ? { offset: offsetParsed.value } : {}),
    ...(limitParsed.value !== undefined ? { limit: limitParsed.value } : {}),
  };
  const outcome = await opened.dispatchTool('searchResources', args);
  return mapToolResult('catalog', outcome, startedAt);
}

function describeCommand(name: CliCommandName) {
  const flags = [...ALLOWED_FLAGS_BY_COMMAND[name]].map(cliFlag);
  if (name === 'apply') flags.push('--dry-run', '--expected-revision');
  const usage = {
    init: '--project <dir> [--scene <relative.json>] [--name <project>] [--title <scene>] [--scene-id <id>] [--width <px> --height <px> --fps <rate>]',
    validate: '--project <dir> [--scene <relative.json>] [--strict]',
    compile: '--project <dir> [--scene <relative.json>] [--include-actions]',
    apply: '--project <dir> [--scene <relative.json>] (--input <file|-> | --payload <json>) [--dry-run] [--expected-revision <rev>]',
    catalog: '--project <dir> [--kind <kind> --text <query> --path-prefix <path> --offset <n> --limit <n>] | --reference <path> [--capability-text <query> --capability-offset <n> --capability-limit <n>] | --character <id> [--model <path> --position <json>]',
    schema: '[--family <name>]',
    app: '<subcommand> [--launch] [--headless] [--timeout-ms <ms>]',
  };
  return { name, summary: COMMAND_SUMMARIES[name], flags, usage: `${name} ${usage[name]}` };
}

function cliFlag(key: string): string {
  return '--' + key.replace(/([A-Z])/g, '-$1').toLowerCase();
}

function describeAppCommands(subcommand?: ParsedCliInvocation['subcommand']) {
  return APP_SUBCOMMANDS.filter(name => !subcommand || name === subcommand)
    .map(name => ({ name, summary: APP_SUMMARIES[name], flags: [...appOptions(name)].map(cliFlag) }));
}

function runSchema(
  payload: Readonly<Record<string, unknown>>,
  startedAt: number,
): CliExecutionOutcome<unknown> {
  const familyFilter = asString(payload.family);
  const allDefinitions = sceneStatementDefinitionRegistry.list();
  const matched = familyFilter
    ? allDefinitions.filter((def) => def.family === familyFilter)
    : allDefinitions;

  if (familyFilter && matched.length === 0) {
    return makeCliError(
      'schema',
      {
        code: 'invalid_arguments',
        message: `Unknown statement family "${familyFilter}"`,
        details: { availableFamilies: allDefinitions.map((def) => def.family) },
      },
      CLI_EXIT_USAGE,
      startedAt,
    );
  }

  return makeCliSuccess(
    'schema',
    {
      commands: CLI_COMMANDS.map(describeCommand),
      appSubcommands: describeAppCommands(),
      appFlags: {
        '--control-url <url> --control-token <token>': 'Use a local HTTP bridge directly (AEON_CONTROL_URL and AEON_CONTROL_TOKEN).',
        '--control-file <path>': 'Read the bridge file (AEON_CONTROL_BRIDGE_FILE or <userData>/control-bridge.json).',
        '--launch': 'Start Electron if the editor is absent. For snapshot and render, open the supplied project and scene first on a new instance.',
        '--headless': 'Launch without a visible editor if the editor is absent.',
        '--keep-alive': 'Leave a newly launched editor running after this command.',
        '--timeout-ms <ms>': 'Set the startup and per-request timeout in milliseconds.',
      },
      globalFlags: {
        '--project <dir>': 'Project directory (fallback: AEON_PROJECT_DIR)',
        '--scene <rel>': 'Project-relative scene JSON path (default: project defaultSceneId or first scene; fallback: AEON_SCENE_REL_PATH)',
        '--mount <id=path>': 'Repeat to mount libraries at @mount/<id>/... Each ID overrides AEON_CLI_MOUNTS and then the profile (AEON_CLI_PROFILE or <userData>/cli-profile.json).',
        '--library-root <dir>': 'Shared library containing templates/. Defaults to AEON_LIBRARY_ROOT, then profile.libraryRoot, then <userData>. Set AEON_NO_DEFAULT_PROFILE=1 to disable automatic discovery.',
        '--input <file|->': 'Read JSON payload from file or stdin ("-")',
        '--payload <json>': 'Inline JSON payload',
        '--dry-run': 'Validate apply without writing to disk',
        '--expected-revision <rev>': 'Optimistic concurrency guard for apply',
        '--compact': 'Emit single-line JSON',
      },
      minimalSceneTemplate: sceneDocumentCodec.parseAndValidate(createTemplateInitializedScene('Untitled Scene')),
      families: matched.map((def) => ({
        family: def.family,
        minimumSceneSchemaVersion: def.minimumSceneSchemaVersion ?? 4,
        attachableTo: def.attachableTo ?? [],
      })),
      transactionSchema: buildAgentWriteToolSchemas().applyAuthoringTransaction,
      authoringReference: PROJECT_AGENT_STATEMENT_AUTHORING_REFERENCE,
    },
    startedAt,
  );
}

export async function runAeonCli(
  argv: readonly string[],
  options: CliRunOptions = {},
): Promise<{ readonly outcome: CliExecutionOutcome<unknown>; readonly compact: boolean }> {
  const startedAt = Date.now();
  const parsed = parseCliArgs(argv, options.env ?? process.env);
  if (!parsed.ok) {
    return {
      compact: false,
      outcome: makeCliError(
        undefined,
        { code: 'invalid_arguments', message: parsed.error, hint: 'Run "schema" for usage and statement reference.' },
        CLI_EXIT_USAGE,
        startedAt,
      ),
    };
  }

  const invocation = parsed.invocation;
  if (invocation.help) {
    return {
      compact: invocation.compact,
      outcome: argv[0] === invocation.command
        ? makeCliSuccess(invocation.command, {
          ...describeCommand(invocation.command),
          ...(invocation.command === 'app' ? { appSubcommands: describeAppCommands(invocation.subcommand) } : {}),
        }, startedAt)
        : runSchema({}, startedAt),
    };
  }

  const unknownFlagError = validateCommandFlags(invocation);
  if (unknownFlagError) {
    return {
      compact: invocation.compact,
      outcome: makeCliError(
        invocation.command,
        { code: 'invalid_arguments', message: unknownFlagError },
        CLI_EXIT_USAGE,
        startedAt,
      ),
    };
  }

  const loaded = await loadPayload(invocation, options.readStdin);
  if (!loaded.ok) {
    return {
      compact: invocation.compact,
      outcome: makeCliError(
        invocation.command,
        { code: 'invalid_arguments', message: loaded.error },
        CLI_EXIT_USAGE,
        startedAt,
      ),
    };
  }

  try {
    let outcome: CliExecutionOutcome<unknown>;
    switch (invocation.command) {
      case 'init':
        outcome = await runInit(invocation, loaded.merged, startedAt);
        break;
      case 'validate':
        outcome = await runValidate(invocation, loaded.merged, startedAt);
        break;
      case 'compile':
        outcome = await runCompile(invocation, loaded.merged, startedAt);
        break;
      case 'apply':
        outcome = await runApply(invocation, loaded.raw, loaded.merged, startedAt);
        break;
      case 'catalog':
        outcome = await runCatalog(invocation, loaded.merged, startedAt);
        break;
      case 'schema':
        outcome = runSchema(loaded.merged, startedAt);
        break;
      case 'app':
        outcome = await runApp(invocation, loaded.merged, options.env ?? process.env, startedAt);
        break;
    }
    return { outcome, compact: invocation.compact };
  } catch (error) {
    return {
      compact: invocation.compact,
      outcome: makeCliError(
        invocation.command,
        { code: 'internal_error', message: error instanceof Error ? error.message : String(error) },
        CLI_EXIT_FAILURE,
        startedAt,
      ),
    };
  }
}
