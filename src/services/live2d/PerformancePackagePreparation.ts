import type { CurrentSceneDocument, PreparedCompiledScene } from '../../api/types/semantic-scene';
import type { Live2DPerformanceResource } from '../../engine/runtime/Live2DRuntimeContracts';
import type { TemplatePackageManifest } from '../template-package/TemplatePackageManifest';
import { PerformanceSceneContext } from './PerformanceSceneContext';
import { PerformancePackageResolutionError, type PerformancePackageReadSession, type PerformancePackageSelection, type PerformancePackageService } from './PerformancePackageService';

/** Resolve once per scene preparation; source keys stay authored and dynamic. */
export async function preparePerformancePackages(
  packages: PerformancePackageService,
  source: CurrentSceneDocument,
  prepared: PreparedCompiledScene,
  resolveRuntimeUri: (reference: string) => Promise<string>,
  session: PerformancePackageReadSession | undefined = undefined,
): Promise<PreparedCompiledScene> {
  session ??= await packages.createReadSession();
  if (!session.manifests.length && !Object.keys(session.state.modelOwners).length) return prepared;
  const context = new PerformanceSceneContext(source);
  const materialized = new Map<string, { readonly root: string; readonly manifest: TemplatePackageManifest }>();
  const resources = new Map<string, { model: string; resource: Live2DPerformanceResource }>();
  const motionSelections = new Map<string, NonNullable<PreparedCompiledScene['live2dMotionSelections']>[number]>();
  const actions = [];
  for (const action of prepared.actions) {
    const params = action.params;
    const motion = params.motion;
    const motionKey = action.action === 'playMotion' && motion && typeof motion === 'object' && !Array.isArray(motion) && 'kind' in motion && motion.kind === 'resource' && 'key' in motion && typeof motion.key === 'string' ? motion.key : undefined;
    // Regeneration also needs the dependency after a resource becomes custom.
    const derivedFrom = action.action === 'playMotion' && motion && typeof motion === 'object' && !Array.isArray(motion) && 'kind' in motion && motion.kind === 'custom' && 'derivedFrom' in motion ? motion.derivedFrom : undefined;
    const derivedKey = derivedFrom && typeof derivedFrom === 'object' && !Array.isArray(derivedFrom) && 'key' in derivedFrom && typeof derivedFrom.key === 'string' ? derivedFrom.key : undefined;
    const expressionKey = action.action === 'setExpression' && typeof params.expression === 'string' ? params.expression : undefined;
    const key = motionKey ?? derivedKey ?? expressionKey;
    if (!key) { actions.push(action); continue; }
    const locator = action.source.companionId
      ? { kind: 'companion' as const, statementId: action.source.statementId, companionId: action.source.companionId }
      : { kind: 'statement' as const, statementId: action.source.statementId };
    const position = context.resolve(locator);
    if (!position.ok || !position.value.model) {
      // Incomplete scenes keep unavailable characters off stage; their saved
      // performances must remain editable without rejecting healthy peers.
      actions.push(action);
      continue;
    }
    let selected: PerformancePackageSelection;
    try {
      selected = await packages.resolve(position.value.model, motionKey || derivedKey ? 'motion' : 'expression', key, session);
    } catch (error) {
      // A preparation from another project must never be committed here.
      if (error instanceof PerformancePackageResolutionError && error.code === 'stale-session') throw error;
      // Resource readiness cannot veto authoring. Keep source/compiled data for
      // editing and retry on the next preparation, but do not play an unresolved
      // key: native short-name fallback could select an unintended resource.
      // Saved custom motions still play without their optional derivation source.
      if (derivedKey || (error instanceof PerformancePackageResolutionError && error.code === 'model-unavailable')) {
        actions.push(action);
      }
      console.warn(`[Live2D] Cannot prepare performance ${position.value.model}/${key}`, error);
      continue;
    }
    let effectiveReference = selected.reference;
    let isProjectCopy = !selected.external || selected.packageScope !== 'library';
    if (selected.external && selected.packageScope === 'library' && session.projectRoot && selected.packageRoot && selected.namespace && typeof packages.ensureAdopted === 'function') {
      try {
        let adoptedInfo = materialized.get(selected.namespace);
        if (!adoptedInfo) {
          const { adopted, manifest } = await packages.ensureAdopted(selected.namespace, selected.packageRoot, session.projectRoot);
          adoptedInfo = {
            root: adopted.manifest.slice(0, adopted.manifest.lastIndexOf('/')),
            manifest,
          };
          materialized.set(selected.namespace, adoptedInfo);
        }
        const adoptedEntry = adoptedInfo.manifest.performanceResources?.entries.find(entry => entry.id === selected.entryId);
        const adoptedFile = adoptedEntry?.files[0]?.file ?? selected.file.file;
        effectiveReference = `${adoptedInfo.root}/${adoptedFile}`;
        isProjectCopy = true;
      } catch (error) {
        if (error instanceof PerformancePackageResolutionError && error.code === 'stale-session') throw error;
        if (derivedKey) actions.push(action);
        console.warn(`[Live2D] Cannot materialize performance package ${selected.namespace}`, error);
        continue;
      }
    }
    // Runtime keys include content-generation references so a package upgrade
    // invalidates timeline signatures, Seek snapshots and Bake caches together.
    const runtimeKey = selected.external
      ? isProjectCopy
        ? `@performance/${selected.kind}/${encodeURIComponent(selected.entryId)}/${effectiveReference}`
        : `@performance/${selected.kind}/${encodeURIComponent(selected.entryId)}/${selected.packageVersion ?? ''}/${effectiveReference}`
      : selected.sourceKey;
    let samplingResource: Live2DPerformanceResource | undefined;
    if (selected.external) {
      if (!selected.file.parameterIds.length) {
        if (derivedKey) actions.push(action);
        console.warn(`[Live2D] Skipping performance without executable parameters: ${key}`);
        continue;
      }
      let runtimeUri: string;
      try {
        runtimeUri = await resolveRuntimeUri(effectiveReference);
        if (!runtimeUri.trim()) throw new Error('Performance resolver returned an empty runtime URI');
      }
      catch (error) {
        if (derivedKey) actions.push(action);
        console.warn(`[Live2D] Cannot prepare performance asset ${effectiveReference}`, error);
        continue;
      }
      const resource: Live2DPerformanceResource = {
        runtimeKey, kind: selected.kind, runtimeFamily: selected.runtimeFamily,
        asset: { source: effectiveReference, runtimeUri },
        metadata: { requiredParameterIds: [...selected.file.parameterIds], allowPartial: true,
          fadeIn: selected.file.fadeInSeconds, fadeOut: selected.file.fadeOutSeconds },
      };
      if (derivedKey) samplingResource = resource;
      else resources.set(JSON.stringify([selected.model, runtimeKey]), { model: selected.model, resource });
    }
    if (selected.kind === 'motion') motionSelections.set(JSON.stringify([selected.model, key]), { model: selected.model, key, runtimeKey,
      ...(samplingResource ? { samplingResource } : {}) });
    actions.push(derivedKey ? action : { ...action, params: motionKey
      ? { ...params, motion: { ...(motion as Record<string, import('../../api/types/semantic-scene').PreparedRuntimeValue>), key: runtimeKey } }
      : { ...params, expression: runtimeKey } });
  }
  return freeze({ ...prepared, actions, live2dPerformances: [...resources.values()], live2dMotionSelections: [...motionSelections.values()] });
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
