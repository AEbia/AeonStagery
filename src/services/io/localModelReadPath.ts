import type { IFileAccess } from './IFileAccess';
import type { ProjectResourceService } from './ProjectResourceService';
import { ProjectPathResolver } from './ProjectPathResolver';

/** Preserve canonical model references; only the I/O path decodes local runtime URLs. */
export function localModelReadPath(reference: string): string {
  let path = reference;
  if (path.startsWith('asset://localhost/')) path = path.slice('asset://localhost/'.length);
  else if (path.startsWith('asset:///')) path = path.slice('asset:///'.length);
  else if (path.startsWith('asset://')) path = path.slice('asset://'.length).replace(/^\/+/, '');
  else if (path.startsWith('file://')) path = path.slice('file://'.length);
  else return reference;

  if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Local model browsing also works outside project roots and with runtime URLs. */
export async function resolveLocalModelReadPath(
  reference: string,
  files?: Pick<IFileAccess, 'readAsset'>,
  resources?: Pick<ProjectResourceService, 'getCurrentProject' | 'resolveForRead'>,
): Promise<string> {
  const path = localModelReadPath(reference);
  const paths = new ProjectPathResolver();
  if (paths.isAbsolutePath(path) || paths.isUrlLike(path)) return path;
  if (resources?.getCurrentProject()) return resources.resolveForRead(path);
  return files ? (await files.readAsset(path)).path : path;
}
