import { useMemo, useSyncExternalStore } from 'react';
import type { ILibraryRoots } from '../../api/interfaces';
import { createTemplatePackageView, type TemplatePackageCatalog } from '../../services/template-package';
import { createLazyPerformanceProfileProvider, createPerformanceProfileProviderFromTemplatePackages } from '../../services/template-package/TemplatePerformanceProfileProvider';
import { createModelCapabilityPort, type ModelCapabilityPort } from '../../services/ai-authoring/ModelCapabilityPort';
import { Live2DPerformanceCatalog } from '../../services/live2d/Live2DPerformanceCatalog';
import { ProjectPathResolver } from '../../services/io/ProjectPathResolver';
import type { IFileAccess } from '../../services/io/IFileAccess';
import type { ProjectResourceService } from '../../services/io/ProjectResourceService';
import type { CinematicCapabilityPort } from '../../services/ai-authoring/CinematicCapabilityCatalog';

export interface EnhancementCapabilityPortsV1 {
  readonly modelCapabilityPort: ModelCapabilityPort;
  readonly cinematicCapabilityPort: CinematicCapabilityPort;
}

interface CapabilityAssemblyInput {
  readonly templatePackages?: TemplatePackageCatalog | null;
  readonly enabledTemplateIds?: readonly string[] | null;
  readonly performanceCatalog?: Live2DPerformanceCatalog | null;
  readonly sourceRevision?: () => string;
}

const unavailableCatalog = new Live2DPerformanceCatalog({
  readFile: async () => { throw new Error('Performance resource reader is unavailable'); },
}, async reference => reference);

/** Both enhancement hosts use the catalog for prompts, fingerprints and gates. */
export function buildEnhancementCapabilityPorts(input: CapabilityAssemblyInput): EnhancementCapabilityPortsV1 {
  const catalog = input.templatePackages ?? null;
  const templateOptions = {
    enabledTemplateIds: input.enabledTemplateIds ? [...input.enabledTemplateIds] : undefined,
  };
  const templateView = () => createTemplatePackageView([...(catalog?.getPackages() ?? [])], templateOptions);
  const view = templateView();
  const presetIds = (presets: Array<Record<string, unknown>>) => presets.flatMap(preset => typeof preset.id === 'string' ? [preset.id] : []);
  const cinematicCapabilityPort: CinematicCapabilityPort = {
    cameraPresets: presetIds(view.cameraPresets),
    lightingPresets: presetIds(view.lightingPresets),
    visualRecipeIds: presetIds(view.visualRecipes),
  };
  const profileProvider = createLazyPerformanceProfileProvider(() => createPerformanceProfileProviderFromTemplatePackages(
    catalog?.getPackages() ?? [], input.enabledTemplateIds ?? undefined,
  ));
  const modelCapabilityPort = createModelCapabilityPort(input.performanceCatalog ?? unavailableCatalog, () => ({
    profileProvider,
    // Refresh counters reset across app sessions; persist the selected sources instead.
    sourceRevision: JSON.stringify([
      input.sourceRevision?.(),
      templateView().packages.map(({ manifest, source }) => [
        manifest.template.id, manifest.template.version, source.scope, source.packageRoot,
      ]),
      input.enabledTemplateIds,
    ]),
  }));
  return { modelCapabilityPort, cinematicCapabilityPort };
}

/** Preserve canonical model references; only the I/O path decodes local runtime URLs. */
function localModelReadPath(reference: string): string {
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

/** Every query reads current model files, project/mount bindings and template facts. */
export function useEnhancementCapabilityPorts(input: {
  readonly templatePackages?: TemplatePackageCatalog | null;
  readonly enabledTemplateIds?: readonly string[] | null;
  readonly fileAccess?: Pick<IFileAccess, 'readFile' | 'readAsset' | 'stat'>;
  readonly projectResources?: Pick<ProjectResourceService, 'getCurrentProject' | 'resolveForRead'>;
  readonly libraryRoots?: Pick<ILibraryRoots, 'getRoots'>;
}): EnhancementCapabilityPortsV1 {
  const { fileAccess, projectResources: resources, libraryRoots } = input;
  const performanceCatalog = useMemo(() => {
    if (!fileAccess) return null;
    const paths = new ProjectPathResolver();
    return new Live2DPerformanceCatalog(fileAccess, async reference => {
      const path = localModelReadPath(reference);
      if (paths.isAbsolutePath(path) || paths.isUrlLike(path)) return path;
      return resources?.getCurrentProject()
        ? resources.resolveForRead(path)
        : (await fileAccess.readAsset(path)).path;
    });
  }, [fileAccess, resources]);
  const templateCatalog = input.templatePackages ?? null;
  const templateRevision = useSyncExternalStore(
    listener => templateCatalog?.subscribe(listener) ?? (() => {}),
    () => templateCatalog?.getRevision() ?? 0,
    () => 0,
  );
  const enabledTemplateKey = JSON.stringify(input.enabledTemplateIds ?? null);
  return useMemo(() => buildEnhancementCapabilityPorts({
    templatePackages: templateCatalog,
    enabledTemplateIds: JSON.parse(enabledTemplateKey) as string[] | null,
    performanceCatalog,
    sourceRevision: () => {
      const project = resources?.getCurrentProject();
      // History, timestamps and scene hashes are session/editor facts, not resource bindings.
      return JSON.stringify([
        project ? [
          project.rootPath, project.metadata.projectId,
          project.metadata.assetRoots, project.metadata.embeddedLibraryMounts,
        ] : null,
        libraryRoots?.getRoots(),
      ]);
    },
  }), [templateCatalog, templateRevision, enabledTemplateKey, performanceCatalog, resources, libraryRoots]);
}
