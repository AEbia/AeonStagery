import type { CurrentSceneDocument } from '../../api/types/semantic-scene';
import { PerformanceSceneContext, type PerformanceSceneLocator, type PerformanceScenePosition } from '../live2d/PerformanceSceneContext';
import { SemanticSceneLineView } from '../semantic-scene/SemanticSceneLineView';
import type { EnhancementStageScopeV1 } from './EnhancementScope';
import { positionModelCapabilities, type EnhancementModelCapabilityPort, type ModelCapabilitiesAtPosition, type ScopedPerformanceResource } from './ModelCapabilityPort';

/** Ephemeral prompt projection; model identities and applicability never collapse into V1. */
export interface ScopedPerformanceCapabilityGroup {
  readonly characterId: string;
  readonly name: string;
  readonly model: string | undefined;
  readonly status: ModelCapabilitiesAtPosition['status'];
  readonly fieldLevelDegrade: boolean;
  readonly lines: readonly { readonly line: number; readonly position: PerformanceScenePosition }[];
  /** Half-open in (time, statementOrder, companionOrder), preserving same-time switches. */
  readonly ranges: readonly { readonly start: PerformanceScenePosition; readonly end: PerformanceScenePosition }[];
  readonly motions: readonly ScopedPerformanceResource[];
  readonly expressions: readonly ScopedPerformanceResource[];
}

export interface ScopedPerformanceCapabilityCatalog {
  readonly version: 2;
  readonly revision: string;
  readonly groups: readonly ScopedPerformanceCapabilityGroup[];
  readonly lookAtTargets: readonly string[];
  readonly reactionTargets: readonly string[];
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
}

export async function buildScopedPerformanceCapabilities(input: {
  readonly document: CurrentSceneDocument;
  readonly scope: EnhancementStageScopeV1;
  readonly modelCapabilities: EnhancementModelCapabilityPort;
}): Promise<ScopedPerformanceCapabilityCatalog> {
  const context = new PerformanceSceneContext(input.document);
  const basePort = positionModelCapabilities(input.modelCapabilities);
  const port = basePort.createReadSession?.() ?? basePort;
  const lines = new SemanticSceneLineView(input.document).internalLines()
    .filter(line => input.scope.writableLines.has(line.line));
  const groups: ScopedPerformanceCapabilityGroup[] = [];
  const queries: { locator: PerformanceSceneLocator; revision: string }[] = [];
  const diagnostics: { code: string; message: string }[] = [];
  for (const character of input.document.meta.characters ?? []) {
    const byModel = new Map<string | undefined, {
      snapshot: ModelCapabilitiesAtPosition;
      lines: { line: number; position: PerformanceScenePosition }[];
      ranges: { start: PerformanceScenePosition; end: PerformanceScenePosition }[];
    }>();
    const read = async (model: string | undefined, locator: PerformanceSceneLocator) => {
      const existing = byModel.get(model);
      if (existing) return existing;
      // An I/O exception is an unavailable capability set, never a successful empty one.
      const snapshot = await port.queryAt({ document: input.document, locator });
      queries.push({ locator, revision: snapshot.revision });
      diagnostics.push(...snapshot.diagnostics);
      if (snapshot.status === 'unconfigured') diagnostics.push({
        code: 'performance_capabilities_unavailable',
        message: `Character "${character.id}" has no model at this position; use lookAt, blink or transform.`,
      });
      if (snapshot.status === 'failed' || snapshot.status === 'unsupported' || snapshot.status === 'target-mismatch') diagnostics.push({
        code: snapshot.status === 'failed' ? 'performance_resource_unavailable' : 'performance_position_unsupported',
        message: `Cannot query performance capabilities for "${character.id}" on model "${model ?? ''}": ${snapshot.status}`,
      });
      const group = { snapshot, lines: [], ranges: [] };
      byModel.set(model, group);
      return group;
    };
    for (const range of context.modelRanges(character.id, input.scope.coreStartTime, input.scope.coreEndTimeExclusive, input.scope.isLastUnit)) {
      const group = await read(range.model, range.locator);
      group.ranges.push({ start: range.start, end: range.end });
    }
    for (const line of lines) {
      const locator: PerformanceSceneLocator = line.kind === 'companion'
        ? { kind: 'companion', statementId: line.statementId, companionId: line.companionId!, target: character.id }
        : { kind: 'statement', statementId: line.statementId, target: character.id };
      const position = context.resolve(locator);
      if (!position.ok) throw new Error(`Cannot resolve capability row ${line.line}: ${position.reason}`);
      const group = await read(position.value.model, locator);
      const { time, statementOrder, companionOrder } = position.value;
      group.lines.push({ line: line.line, position: { time, statementOrder, companionOrder } });
    }
    for (const [model, group] of byModel) groups.push({
      characterId: character.id, name: character.name, model,
      status: group.snapshot.status, fieldLevelDegrade: group.snapshot.status === 'unconfigured',
      lines: group.lines, ranges: group.ranges,
      motions: group.snapshot.motions, expressions: group.snapshot.expressions,
    });
  }
  const targets = (input.document.meta.characters ?? []).map(character => character.id);
  return {
    version: 2,
    // Host-only query facts are hashed; canonical document/profile/resource payloads never enter the prompt.
    revision: revisionOf([context.bindingRevision, queries]),
    groups, lookAtTargets: targets, reactionTargets: targets,
    diagnostics: [...new Map(diagnostics.map(item => [JSON.stringify(item), item])).values()],
  };
}

function revisionOf(value: unknown): string {
  const json = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < json.length; index++) hash = Math.imul(hash ^ json.charCodeAt(index), 16777619);
  return `scoped-performance:${(hash >>> 0).toString(16)}:${json.length}`;
}
