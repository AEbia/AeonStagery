import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MOUNT_ID_PATTERN, type ExternalLibraryMount } from '../../api/types/project';

export const CLI_PROFILE_FILENAME = 'cli-profile.json';

export interface CliProfileData {
  version: 1;
  updatedAt?: string;
  deletedMountIds?: string[];
  libraryRoot?: string;
  externalMounts?: ExternalLibraryMount[];
}

type Environment = Readonly<Record<string, string | undefined>>;

export function resolveAeonUserDataDir(env: Environment = process.env): string | undefined {
  const override = env.AEON_USER_DATA?.trim() || env.AEON_E2E_USER_DATA?.trim();
  if (override) return path.resolve(override);

  // An injected environment without a home directory must not inherit the host's library.
  const home = env.HOME?.trim() || (env === process.env ? os.homedir() : undefined);
  if (process.platform === 'win32') {
    const user = env.USERPROFILE?.trim() || home;
    const appData = env.APPDATA?.trim() || (user && path.join(user, 'AppData', 'Roaming'));
    return appData && path.resolve(appData, 'AeonStagery');
  }
  if (process.platform === 'darwin') {
    return home && path.resolve(home, 'Library', 'Application Support', 'AeonStagery');
  }
  const config = env.XDG_CONFIG_HOME?.trim() || (home && path.join(home, '.config'));
  return config && path.resolve(config, 'AeonStagery');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readProfile(filename: string): CliProfileData | undefined {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!isRecord(data) || data.version !== 1) return undefined;

    const externalMounts: ExternalLibraryMount[] = [];
    if (Array.isArray(data.externalMounts)) {
      for (const mount of data.externalMounts) {
        if (!isRecord(mount) || typeof mount.id !== 'string' || typeof mount.path !== 'string') continue;
        const id = mount.id.trim();
        const root = mount.path.trim();
        if (MOUNT_ID_PATTERN.test(id) && root) externalMounts.push({ id, path: path.resolve(root) });
      }
    }
    const root = typeof data.libraryRoot === 'string' ? data.libraryRoot.trim() : '';
    return { version: 1, externalMounts, ...(root ? { libraryRoot: path.resolve(root) } : {}) };
  } catch {
    // An absent, unreadable or malformed profile must not block a CLI command.
    return undefined;
  }
}

function fileInfo(filename: string): fs.Stats | undefined {
  try {
    return fs.statSync(filename, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function existingFile(filename: string): string | undefined {
  return fileInfo(filename)?.isFile() ? filename : undefined;
}

export function discoverCliProfile(env: Environment): {
  externalMounts: ExternalLibraryMount[];
  libraryRoot?: string;
} {
  const userData = env.AEON_NO_DEFAULT_PROFILE === '1' ? undefined : resolveAeonUserDataDir(env);
  const defaultFile = userData && existingFile(path.join(userData, CLI_PROFILE_FILENAME));
  const explicitFile = env.AEON_CLI_PROFILE?.trim();
  const filename = explicitFile ? existingFile(explicitFile) : defaultFile;
  const profile = filename ? readProfile(filename) : undefined;
  let libraryRoot = profile?.libraryRoot;
  if (!libraryRoot && userData && (defaultFile || fileInfo(path.join(userData, 'templates'))?.isDirectory())) {
    libraryRoot = userData;
  }
  return { externalMounts: profile?.externalMounts ?? [], libraryRoot };
}
