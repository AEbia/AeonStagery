export const CLI_EXIT_OK = 0 as const;
export const CLI_EXIT_FAILURE = 1 as const;
export const CLI_EXIT_USAGE = 2 as const;
export const CLI_EXIT_CONFLICT = 3 as const;

export type CliExitCode =
  | typeof CLI_EXIT_OK
  | typeof CLI_EXIT_FAILURE
  | typeof CLI_EXIT_USAGE
  | typeof CLI_EXIT_CONFLICT;

export interface CliResponseMeta {
  readonly durationMs: number;
  readonly dryRun?: boolean;
  readonly sceneRevision?: string;
}

export interface CliErrorDetail {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
  readonly retryable?: boolean;
  readonly diagnostics?: readonly unknown[];
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface CliSuccessEnvelope<T = unknown> {
  readonly ok: true;
  readonly command: string;
  readonly data: T;
  readonly meta: CliResponseMeta;
}

export interface CliErrorEnvelope {
  readonly ok: false;
  readonly command?: string;
  readonly error: CliErrorDetail;
  readonly meta: CliResponseMeta;
}

export type CliEnvelope<T = unknown> = CliSuccessEnvelope<T> | CliErrorEnvelope;

export interface CliExecutionOutcome<T = unknown> {
  readonly exitCode: CliExitCode;
  readonly envelope: CliEnvelope<T>;
}

export function makeCliSuccess<T>(
  command: string,
  data: T,
  startedAt: number,
  extraMeta?: { readonly dryRun?: boolean; readonly sceneRevision?: string },
): CliExecutionOutcome<T> {
  return {
    exitCode: CLI_EXIT_OK,
    envelope: {
      ok: true,
      command,
      data,
      meta: {
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(extraMeta?.dryRun !== undefined ? { dryRun: extraMeta.dryRun } : {}),
        ...(extraMeta?.sceneRevision !== undefined ? { sceneRevision: extraMeta.sceneRevision } : {}),
      },
    },
  };
}

export function makeCliError(
  command: string | undefined,
  error: CliErrorDetail,
  exitCode: CliExitCode,
  startedAt: number,
): CliExecutionOutcome<never> {
  return {
    exitCode,
    envelope: {
      ok: false,
      ...(command ? { command } : {}),
      error,
      meta: {
        durationMs: Math.max(0, Date.now() - startedAt),
      },
    },
  };
}

export function exitCodeForErrorCode(code: string): CliExitCode {
  if (code === 'invalid_arguments' || code === 'unknown_command') {
    return CLI_EXIT_USAGE;
  }
  if (
    code === 'busy'
    || code === 'revision_conflict'
    || code === 'version_conflict'
    || code === 'scene_already_exists'
    || code === 'project_already_exists'
  ) {
    return CLI_EXIT_CONFLICT;
  }
  return CLI_EXIT_FAILURE;
}
