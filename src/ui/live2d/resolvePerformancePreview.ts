import type { IFileAccess } from '../../services/io/IFileAccess';
import type { PerformancePackageService } from '../../services/live2d/PerformancePackageService';
import type { ProjectResourceService } from '../../services/io/ProjectResourceService';
import type { ResourceAuthoringService } from '../../services/resource-authoring';
import { readLive2DPerformanceFileMetadata } from '../../services/live2d/Live2DPerformanceFileMetadata';
import type { Live2DPerformanceResource } from '../../engine/runtime/Live2DRuntimeContracts';
import type { Live2DPerformanceFileMetadata } from '../../services/live2d/Live2DPerformanceSources';
import type { PerformanceItem } from './performanceBrowserModel';
import { resolveLocalModelReadPath } from '../../services/io/localModelReadPath';

export async function resolvePerformancePreview(item: PerformanceItem, services: {
  fileAccess?: IFileAccess; performancePackages?: PerformancePackageService;
  projectResources?: ProjectResourceService; resourceAuthoring?: ResourceAuthoringService;
}, includeFileMetadata = true, forceExternal = false): Promise<{ key: string; resource?: Live2DPerformanceResource; metadata?: Live2DPerformanceFileMetadata }> {
  const files = services.fileAccess;
  if (!files) throw new Error('文件服务不可用，请重新打开项目。');
  const resolve = (reference: string) => resolveLocalModelReadPath(reference, files, services.projectResources);
  let reference: string;
  let path: string;
  let fadeIn: number | undefined;
  let fadeOut: number | undefined;
  let nativeKey: string | undefined;
  let packageFile: import('../../services/live2d/PerformancePackage').PerformancePackageFile | undefined;
  if (item.packageEntry) {
    reference = item.packageEntry.reference; path = await resolve(reference);
    packageFile = item.packageEntry.file;
    fadeIn = packageFile.fadeInSeconds; fadeOut = packageFile.fadeOutSeconds;
  } else if (item.external) {
    const candidate = item.external.declarations[0];
    if (!candidate || !services.resourceAuthoring) throw new Error('找不到此独立文件，请刷新资源目录。');
    reference = item.external.identity.reference;
    path = await services.resourceAuthoring.resolvePerformanceFile(candidate);
  } else if (item.declaration?.file) {
    reference = item.declaration.file.reference; path = await resolve(reference);
    fadeIn = item.declaration.fadeInSeconds; fadeOut = item.declaration.fadeOutSeconds;
  } else if (services.performancePackages) {
    const selection = await services.performancePackages.resolve(item.model, item.kind, item.key);
    reference = selection.reference; path = await resolve(reference);
    fadeIn = selection.file.fadeInSeconds; fadeOut = selection.file.fadeOutSeconds;
    if (!selection.external) nativeKey = selection.sourceKey;
    packageFile = selection.file;
  } else return { key: item.key };
  // Independent files have no manifest parameter metadata; their selected preview
  // must inspect the file to retain registry compatibility and zero-parameter rejection.
  if (!includeFileMetadata && !item.external && !forceExternal) {
    if (nativeKey !== undefined) return { key: nativeKey };
    if (!item.external && item.declaration) return { key: item.key };
    const key = `preview:${item.id}`;
    return { key, resource: { runtimeKey: key, kind: item.kind,
      asset: { source: reference, runtimeUri: /^(asset|https?):\/\//.test(path) ? path : encodeURI(`asset://localhost/${path.replace(/\\/g, '/')}`) },
      runtimeFamily: packageFile ? (packageFile.format.startsWith('cubism2') ? 'cubism2' : 'cubism3-plus') : /\.(mtn|exp\.json)$/i.test(path) ? 'cubism2' : 'cubism3-plus',
      metadata: { allowPartial: true, requiredParameterIds: packageFile ? [...packageFile.parameterIds] : undefined, fadeIn, fadeOut } } };
  }
  const fileMetadata = readLive2DPerformanceFileMetadata((await files.readFile(path)).data, item.kind, { kind: 'file', reference, resolvedPath: path });
  const metadata = { ...fileMetadata, fadeInSeconds: fadeIn ?? fileMetadata.fadeInSeconds, fadeOutSeconds: fadeOut ?? fileMetadata.fadeOutSeconds };
  if (!forceExternal && nativeKey !== undefined) return { key: nativeKey, metadata };
  if (!forceExternal && !item.external && item.declaration) return { key: item.key, metadata };
  const key = `preview:${item.id}`;
  const runtimeUri = /^(asset|https?):\/\//.test(path) ? path : encodeURI(`asset://localhost/${path.replace(/\\/g, '/')}`);
  return { key, metadata, resource: { runtimeKey: key, kind: item.kind,
    asset: { source: reference, runtimeUri }, runtimeFamily: metadata.format.startsWith('cubism2') ? 'cubism2' : 'cubism3-plus',
    metadata: { requiredParameterIds: [...metadata.parameterIds], allowPartial: true, fadeIn: fadeIn ?? metadata.fadeInSeconds, fadeOut: fadeOut ?? metadata.fadeOutSeconds } } };
}
