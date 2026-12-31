import type { CurrentSceneDocument } from '../../api/types/semantic-scene';
import { PerformanceSceneContext, type PerformanceSceneEvent } from '../live2d/PerformanceSceneContext';
import { positionModelCapabilities, type EnhancementModelCapabilityPort, type ModelCapabilitySelectionResult } from './ModelCapabilityPort';

export interface PerformanceCapabilityResourceDiagnostic {
  readonly gate: 'resource';
  readonly severity: 'error';
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

/** Validate the fully applied candidate, including edits to entrances and order. */
export async function validatePerformanceResourceCapabilities(
  document: CurrentSceneDocument,
  capabilities: EnhancementModelCapabilityPort,
): Promise<readonly PerformanceCapabilityResourceDiagnostic[]> {
  const context = new PerformanceSceneContext(document);
  const basePort = positionModelCapabilities(capabilities);
  const port = basePort.createReadSession?.() ?? basePort;
  const diagnostics: PerformanceCapabilityResourceDiagnostic[] = [];
  const push = (code: string, message: string, path: string) => {
    diagnostics.push({ gate: 'resource', severity: 'error', code, message, path });
  };

  for (const event of context.events) {
    if (event.source.type !== 'characterPerformance') continue;
    const { motion, expression } = event.source.params;
    const fields = [
      ...(motion && motion.kind === 'resource' && motion.key ? [{ kind: 'motion' as const, key: motion.key }] : []),
      ...(expression ? [{ kind: 'expression' as const, key: expression }] : []),
    ];
    if (!fields.length && (!motion || motion.kind !== 'custom')) continue;
    const path = performancePath(event);
    const position = context.resolve(event.locator);
    if (!position.ok) {
      const code = position.reason === 'unknown-character' ? 'performance_target_missing'
        : position.reason === 'missing-target' || position.reason === 'missing-speaker' ? 'performance_target_unresolved'
          : 'performance_position_unsupported';
      push(code, `Performance position cannot be resolved: ${position.reason}`, `${path}.target`);
      continue;
    }
    // Custom tracks are self-contained. derivedFrom is provenance, never a
    // resource permission or a persistent constraint on the target model.
    for (const field of fields) {
      let result: ModelCapabilitySelectionResult;
      try {
        result = await port.resolveSelectionAt({
          document, locator: event.locator,
          selection: { kind: 'saved', resourceKind: field.kind, key: field.key },
        });
      } catch (error) {
        push('model_capabilities_unavailable', error instanceof Error ? error.message : String(error), path);
        break;
      }
      if (result.ok) continue;
      const fieldPath = `${path}.${field.kind}`;
      switch (result.reason) {
        case 'unconfigured':
          push(`${field.kind}_without_model`, `${field.kind} "${field.key}" requires a configured model`, fieldPath);
          break;
        case 'failed':
          push('model_capabilities_unavailable', result.message || `Model capabilities for "${position.value.model}" could not be read`, path);
          break;
        case 'target-mismatch':
          push('performance_target_mismatch', `Performance target does not match the model at ${path}`, fieldPath);
          break;
        case 'unsupported':
          push('performance_selection_unsupported', `${field.kind} "${field.key}" cannot be selected at this position`, fieldPath);
          break;
        case 'resource-not-found':
          push(`${field.kind}_unavailable`, `${field.kind} "${field.key}" is not available on model "${position.value.model ?? position.value.characterId}"`, fieldPath);
          break;
      }
      if (result.reason === 'failed') break;
    }
  }
  return diagnostics;
}

function performancePath({ locator }: PerformanceSceneEvent): string {
  return `statement:${locator.statementId}${locator.kind === 'companion' ? `.companion:${locator.companionId}` : ''}.params`;
}
