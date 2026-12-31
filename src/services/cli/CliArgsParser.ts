import * as path from 'node:path';
import { APP_CONTROL_ACTIONS } from '../../api/types/app-control';
import type { ExternalLibraryMount } from '../../api/types/project';
import { MOUNT_ID_PATTERN } from '../../api/types/project';
import { discoverCliProfile } from './CliProfileDiscovery';

export const CLI_COMMANDS = [
  'init',
  'validate',
  'compile',
  'apply',
  'catalog',
  'schema',
  'app',
] as const;

export type CliCommandName = (typeof CLI_COMMANDS)[number];
export const APP_SUBCOMMANDS = [...APP_CONTROL_ACTIONS, 'quit'] as const;
export type AppSubcommand = (typeof APP_SUBCOMMANDS)[number];

export interface ParsedCliInvocation {
  readonly command: CliCommandName;
  readonly subcommand?: AppSubcommand;
  readonly projectDir?: string;
  readonly sceneRelPath?: string;
  readonly sceneRelPathExplicit: boolean;
  readonly mounts: readonly ExternalLibraryMount[];
  readonly libraryRoot?: string;
  readonly inputSource?: string;
  readonly inlinePayload?: string;
  readonly dryRun: boolean;
  readonly expectedRevision?: string;
  readonly compact: boolean;
  readonly help: boolean;
  readonly flags: Readonly<Record<string, string | boolean | readonly string[]>>;
}

export type CliParseResult =
  | { readonly ok: true; readonly invocation: ParsedCliInvocation }
  | { readonly ok: false; readonly error: string };

const COMMAND_SET: ReadonlySet<string> = new Set(CLI_COMMANDS);

const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'project',
  'project-dir',
  'scene',
  'scene-rel-path',
  'mount',
  'library-root',
  'input',
  'payload',
  'expected-revision',
]);

const GLOBAL_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  'dry-run',
  'compact',
  'pretty',
  'help',
]);

const COMMAND_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  'include-actions',
  'overwrite',
  'no-register',
  'strict',
]);

const APP_BOOLEAN_FLAGS = new Set([
  'launch', 'headless', 'keep-alive', 'no-audio', 'no-subtitles', 'subtitle-only', 'subtitle-chroma',
]);
const REPEATABLE_FLAGS: ReadonlySet<string> = new Set(['model', 'models', 'template', 'templates', 'at']);

export function kebabToCamel(value: string): string {
  return value.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

export function parseMountSpec(
  spec: string,
): { ok: true; mount: ExternalLibraryMount } | { ok: false; error: string } {
  const eq = spec.indexOf('=');
  if (eq <= 0 || eq === spec.length - 1) {
    return { ok: false, error: `Invalid --mount "${spec}": expected "<id>=<path>"` };
  }
  const id = spec.slice(0, eq).trim();
  const rawPath = spec.slice(eq + 1).trim();
  if (!MOUNT_ID_PATTERN.test(id)) {
    return { ok: false, error: `Invalid mount id "${id}": must match ${MOUNT_ID_PATTERN.source}` };
  }
  if (!rawPath) {
    return { ok: false, error: `Mount "${id}" requires a non-empty path` };
  }
  return { ok: true, mount: { id, path: path.resolve(rawPath) } };
}

export function parseEnvMounts(
  raw: string | undefined,
): { ok: true; mounts: ExternalLibraryMount[] } | { ok: false; error: string } {
  if (!raw || raw.trim() === '') return { ok: true, mounts: [] };
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'AEON_CLI_MOUNTS JSON is invalid' };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, error: 'AEON_CLI_MOUNTS must be a JSON array or id=path;... list' };
    }
    const mounts: ExternalLibraryMount[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: 'AEON_CLI_MOUNTS entries must be objects with id and path' };
      }
      const record = item as Record<string, unknown>;
      if (typeof record.id !== 'string' || typeof record.path !== 'string') {
        return { ok: false, error: 'AEON_CLI_MOUNTS entries require string id and path' };
      }
      const validated = parseMountSpec(`${record.id}=${record.path}`);
      if (!validated.ok) return validated;
      mounts.push(validated.mount);
    }
    return { ok: true, mounts };
  }

  const mounts: ExternalLibraryMount[] = [];
  for (const part of trimmed.split(';')) {
    const piece = part.trim();
    if (!piece) continue;
    const validated = parseMountSpec(piece);
    if (!validated.ok) return validated;
    mounts.push(validated.mount);
  }
  return { ok: true, mounts };
}

export function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): CliParseResult {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return {
      ok: true,
      invocation: {
        command: 'schema',
        sceneRelPathExplicit: false,
        mounts: [],
        dryRun: false,
        compact: false,
        help: true,
        flags: {},
      },
    };
  }

  const rawCommand = argv[0]!;
  if (!COMMAND_SET.has(rawCommand)) {
    return {
      ok: false,
      error: `Unknown command "${rawCommand}". Expected one of: ${CLI_COMMANDS.join(', ')}`,
    };
  }
  const command = rawCommand as CliCommandName;
  const subcommand = command === 'app' ? APP_SUBCOMMANDS.find(name => name === argv[1]) : undefined;
  if (command === 'app' && !subcommand && argv[1] !== '--help' && argv[1] !== '-h') {
    return { ok: false, error: `Expected an app subcommand: ${APP_SUBCOMMANDS.join(', ')}` };
  }

  const envMounts = parseEnvMounts(env.AEON_CLI_MOUNTS);
  if (!envMounts.ok) return envMounts;
  const profile = discoverCliProfile(env);
  const mountsById = new Map<string, ExternalLibraryMount>();
  for (const mount of [...profile.externalMounts, ...envMounts.mounts]) {
    mountsById.set(mount.id, mount);
  }

  let projectDir = env.AEON_PROJECT_DIR?.trim() || undefined;
  let sceneRelPath = env.AEON_SCENE_REL_PATH?.trim() || undefined;
  let sceneRelPathExplicit = false;
  const envLibraryRoot = env.AEON_LIBRARY_ROOT?.trim();
  let libraryRoot = envLibraryRoot ? path.resolve(envLibraryRoot) : profile.libraryRoot;
  let inputSource: string | undefined;
  let inlinePayload: string | undefined;
  let dryRun = false;
  let expectedRevision: string | undefined;
  let compact = false;
  let help = false;
  const flags: Record<string, string | boolean | string[]> = {};

  let cursor = subcommand ? 2 : 1;
  while (cursor < argv.length) {
    const raw = argv[cursor]!;
    cursor += 1;

    if (raw === '-h') {
      help = true;
      continue;
    }

    if (!raw.startsWith('--')) {
      return { ok: false, error: `Unexpected positional argument "${raw}" (use named --flags)` };
    }

    const eq = raw.indexOf('=');
    const name = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
    const inlineValue = eq === -1 ? undefined : raw.slice(eq + 1);
    if (!name) {
      return { ok: false, error: `Empty option name in "${raw}"` };
    }

    if (GLOBAL_BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        return { ok: false, error: `Boolean option --${name} does not accept a value` };
      }
      if (name === 'dry-run') dryRun = true;
      else if (name === 'compact') compact = true;
      else if (name === 'pretty') compact = false;
      else if (name === 'help') help = true;
      continue;
    }

    if (GLOBAL_VALUE_FLAGS.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[cursor];
        if (next === undefined || (next.startsWith('--') && next !== '-')) {
          return { ok: false, error: `Option --${name} requires a value` };
        }
        value = next;
        cursor += 1;
      }
      if (name === 'project' || name === 'project-dir') projectDir = value;
      else if (name === 'scene' || name === 'scene-rel-path') {
        sceneRelPath = value;
        sceneRelPathExplicit = true;
      } else if (name === 'input') inputSource = value;
      else if (name === 'payload') inlinePayload = value;
      else if (name === 'expected-revision') expectedRevision = value;
      else if (name === 'library-root') {
        const trimmed = value.trim();
        if (!trimmed) {
          return { ok: false, error: 'Option --library-root requires a non-empty path' };
        }
        libraryRoot = path.resolve(trimmed);
      } else if (name === 'mount') {
        const parsedMount = parseMountSpec(value);
        if (!parsedMount.ok) return parsedMount;
        mountsById.set(parsedMount.mount.id, parsedMount.mount);
      }
      continue;
    }

    // Template order determines package priority, including when the aliases are interleaved.
    const camelName = command === 'init' && name === 'templates' ? 'template' : kebabToCamel(name);
    if (subcommand === 'render' && (name === 'include-audio' || name === 'include-subtitles')
      && inlineValue === undefined && (argv[cursor] === undefined || argv[cursor]?.startsWith('-'))) {
      flags[camelName] = true;
      continue;
    }
    if (COMMAND_BOOLEAN_FLAGS.has(name) || (command === 'app' && APP_BOOLEAN_FLAGS.has(name))) {
      if (inlineValue !== undefined) {
        if (inlineValue === 'true') flags[camelName] = true;
        else if (inlineValue === 'false') flags[camelName] = false;
        else return { ok: false, error: `Boolean option --${name} expects true or false` };
      } else {
        flags[camelName] = true;
      }
      continue;
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = argv[cursor];
      if (next === undefined || (next.startsWith('--') && next !== '-')) {
        return { ok: false, error: `Option --${name} requires a value` };
      }
      value = next;
      cursor += 1;
    }

    if (REPEATABLE_FLAGS.has(name)) {
      const current = flags[camelName];
      if (Array.isArray(current)) {
        current.push(value);
      } else if (typeof current === 'string') {
        flags[camelName] = [current, value];
      } else {
        flags[camelName] = [value];
      }
    } else {
      flags[camelName] = value;
    }
  }

  return {
    ok: true,
    invocation: {
      command,
      ...(subcommand ? { subcommand } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
      ...(sceneRelPath !== undefined ? { sceneRelPath } : {}),
      sceneRelPathExplicit,
      mounts: [...mountsById.values()],
      ...(libraryRoot !== undefined ? { libraryRoot } : {}),
      ...(inputSource !== undefined ? { inputSource } : {}),
      ...(inlinePayload !== undefined ? { inlinePayload } : {}),
      dryRun,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      compact,
      help,
      flags,
    },
  };
}
