export {
  CLI_EXIT_CONFLICT,
  CLI_EXIT_FAILURE,
  CLI_EXIT_OK,
  CLI_EXIT_USAGE,
  exitCodeForErrorCode,
  makeCliError,
  makeCliSuccess,
  type CliEnvelope,
  type CliErrorDetail,
  type CliErrorEnvelope,
  type CliExecutionOutcome,
  type CliExitCode,
  type CliResponseMeta,
  type CliSuccessEnvelope,
} from './CliProtocol';
export {
  APP_SUBCOMMANDS,
  CLI_COMMANDS,
  kebabToCamel,
  parseCliArgs,
  parseEnvMounts,
  parseMountSpec,
  type AppSubcommand,
  type CliCommandName,
  type CliParseResult,
  type ParsedCliInvocation,
} from './CliArgsParser';
export { runAeonCli, type CliRunOptions } from './CliCommands';
export { CLI_PROFILE_FILENAME, resolveAeonUserDataDir, type CliProfileData } from './CliProfileDiscovery';
export {
  AppControlLaunchError,
  discoverAppControlConnection,
  launchManagedApp,
  sendAppControlQuit,
  sendAppControlRequest,
  type AppControlConnection,
  type AppControlDiscoveryResult,
  type AppControlOptions,
  type ManagedApp,
} from './AppControlClient';
