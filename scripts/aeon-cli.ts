import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI_EXIT_FAILURE, makeCliError, runAeonCli } from '../src/services/cli';

async function main(): Promise<number> {
  // Keep stdout pure machine-readable JSON; route internal logs to stderr.
  const routeToStderr = (...args: unknown[]): void => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
  };
  console.log = routeToStderr;
  console.info = routeToStderr;
  console.debug = routeToStderr;
  console.warn = routeToStderr;

  const { outcome, compact } = await runAeonCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(outcome.envelope, null, compact ? undefined : 2)}\n`);
  return outcome.exitCode;
}

const isEntrypoint = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const startedAt = Date.now();
  void main()
    .then((exitCode) => process.exit(exitCode))
    .catch((error: unknown) => {
      const fallback = makeCliError(
        undefined,
        { code: 'internal_error', message: error instanceof Error ? error.message : String(error) },
        CLI_EXIT_FAILURE,
        startedAt,
      );
      process.stdout.write(`${JSON.stringify(fallback.envelope, null, 2)}\n`);
      process.exit(fallback.exitCode);
    });
}
