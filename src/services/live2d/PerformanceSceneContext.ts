import type { SemanticAuthoringLocator } from '../../api/types/authoring';
import type { CurrentSceneDocument, DialogueCompanion, SceneStatement } from '../../api/types/semantic-scene';

/** Insertion indices refer to canonical arrays, before the item at that index. */
export type PerformanceSceneLocator = (SemanticAuthoringLocator & { readonly target?: string })
  | {
    readonly kind: 'insert-statement';
    readonly statementIndex: number;
    readonly time: number;
    readonly target: string;
  }
  | {
    readonly kind: 'insert-companion';
    readonly statementId: string;
    readonly companionIndex: number;
    readonly anchor: DialogueCompanion['anchor'];
    readonly offset: number;
    readonly target: string;
  };

export interface PerformanceScenePosition {
  readonly time: number;
  readonly statementOrder: number;
  /** Parent is 0; its companions are 1, 2, ... in canonical array order. */
  readonly companionOrder: number;
  readonly speakerId?: string;
}

export interface PerformanceSceneEvent extends PerformanceScenePosition {
  readonly locator: SemanticAuthoringLocator;
  readonly source: SceneStatement | DialogueCompanion;
}

export type PerformanceSceneResolution =
  | { readonly ok: true; readonly value: PerformanceScenePosition & {
    readonly characterId: string;
    /** Undefined means the character exists but has no configured model. */
    readonly model: string | undefined;
  } }
  | { readonly ok: false; readonly reason:
    | 'statement-not-found' | 'companion-not-found' | 'parent-not-dialogue'
    | 'invalid-insertion-index' | 'invalid-time' | 'missing-target'
    | 'missing-speaker' | 'unknown-character' };

export interface PerformanceModelRange {
  readonly model: string | undefined;
  readonly start: PerformanceScenePosition;
  readonly end: PerformanceScenePosition;
  readonly locator: PerformanceSceneLocator;
}

interface ModelChange extends PerformanceScenePosition {
  readonly model: string | undefined;
  readonly locator: SemanticAuthoringLocator;
}

/**
 * Pure, document-scoped projection. Rebuild after source edits. No compiled
 * actions, selection, stage state or resource I/O participate in resolution.
 */
export class PerformanceSceneContext {
  readonly events: readonly PerformanceSceneEvent[];
  readonly bindingRevision: string;
  private readonly statements = new Map<string, { statement: SceneStatement; index: number }>();
  private readonly byLocator = new Map<string, PerformanceSceneEvent>();
  private readonly characters: ReadonlyMap<string, NonNullable<CurrentSceneDocument['meta']['characters']>[number]>;
  private readonly modelChanges = new Map<string, ModelChange[]>();

  constructor(readonly document: CurrentSceneDocument) {
    this.characters = new Map((document.meta.characters ?? []).map((character) => [character.id, character]));
    const events: PerformanceSceneEvent[] = [];
    document.statements.forEach((statement, statementOrder) => {
      this.statements.set(statement.id, { statement, index: statementOrder });
      events.push({
        locator: { kind: 'statement', statementId: statement.id }, source: statement,
        time: statement.time, statementOrder, companionOrder: 0,
      });
      (statement.companions ?? []).forEach((companion, index) => {
        events.push({
          locator: { kind: 'companion', statementId: statement.id, companionId: companion.id },
          source: companion, statementOrder, companionOrder: index + 1,
          time: companionTime(statement, companion),
          speakerId: statement.type === 'dialogue' ? statement.params.speakerId : undefined,
        });
      });
    });
    this.events = events.sort(comparePosition);
    for (const event of this.events) {
      this.byLocator.set(locatorKey(event.locator), event);
      const source = event.source;
      if (!validTime(event.time) || source.type !== 'characterPresence' || source.params.mode !== 'enter') continue;
      if (event.locator.kind === 'companion'
        && this.statements.get(event.locator.statementId)?.statement.type !== 'dialogue') continue;
      const characterId = resolveTarget(source.params.id, event.speakerId);
      if (!characterId || !this.characters.has(characterId)) continue;
      const changes = this.modelChanges.get(characterId) ?? [];
      // Match lowerCharacterPresence: variant alone never changes the model.
      changes.push({ ...event, model: source.params.model ?? this.characters.get(characterId)?.model });
      this.modelChanges.set(characterId, changes);
    }
    this.bindingRevision = JSON.stringify([document.sceneId, document.meta.characters, this.events.map(event => [
      event.locator, event.time, event.statementOrder, event.companionOrder, event.speakerId,
      characterTarget(event.source), event.source.type === 'characterPresence' ? event.source.params : undefined,
    ])]);
  }

  resolve(locator: PerformanceSceneLocator): PerformanceSceneResolution {
    let position: PerformanceScenePosition;
    let target: string | undefined;
    if (locator.kind === 'insert-statement') {
      if (!validIndex(locator.statementIndex, this.statements.size)) return failure('invalid-insertion-index');
      position = { time: locator.time, statementOrder: locator.statementIndex, companionOrder: -1 };
      target = locator.target;
    } else {
      const parent = this.statements.get(locator.statementId);
      if (!parent) return failure('statement-not-found');
      if (locator.kind !== 'statement' && parent.statement.type !== 'dialogue') return failure('parent-not-dialogue');
      if (locator.kind === 'insert-companion') {
        if (!validIndex(locator.companionIndex, parent.statement.companions?.length ?? 0)) return failure('invalid-insertion-index');
        position = {
          time: companionTime(parent.statement, locator),
          statementOrder: parent.index, companionOrder: locator.companionIndex + 0.5,
          speakerId: parent.statement.type === 'dialogue' ? parent.statement.params.speakerId : undefined,
        };
        target = locator.target;
      } else {
        const event = this.byLocator.get(locatorKey(locator));
        if (!event) return failure('companion-not-found');
        position = event;
        target = locator.target ?? characterTarget(event.source);
      }
    }
    if (!validTime(position.time)) return failure('invalid-time');
    if (!target) return failure('missing-target');
    const characterId = resolveTarget(target, position.speakerId);
    if (!characterId) return failure('missing-speaker');
    const character = this.characters.get(characterId);
    if (!character) return failure('unknown-character');

    const changes = this.modelChanges.get(characterId) ?? [];
    // Find the last entrance at or before this exact position, including a
    // selected entrance itself. Insertions sit just before their chosen slot.
    let start = 0;
    let end = changes.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (comparePosition(changes[mid], position) <= 0) start = mid + 1;
      else end = mid;
    }
    const model = start ? changes[start - 1].model : character.model;
    return { ok: true, value: {
      time: position.time, statementOrder: position.statementOrder, companionOrder: position.companionOrder,
      speakerId: position.speakerId, characterId, model,
    } };
  }

  /** Half-open canonical position ranges, including same-time source order. */
  modelRanges(characterId: string, startTime: number, endTime: number, endInclusive: boolean): readonly PerformanceModelRange[] {
    const character = this.characters.get(characterId);
    if (!character || !validTime(startTime) || !validTime(endTime) || endTime < startTime) return [];
    let start: PerformanceScenePosition = { time: startTime, statementOrder: -1, companionOrder: 0 };
    const end: PerformanceScenePosition = {
      time: endTime,
      statementOrder: endInclusive ? this.document.statements.length + 1 : -1,
      companionOrder: 0,
    };
    let model = character.model;
    let locator: PerformanceSceneLocator = { kind: 'insert-statement', statementIndex: 0, time: startTime, target: characterId };
    const ranges: PerformanceModelRange[] = [];
    for (const change of this.modelChanges.get(characterId) ?? []) {
      if (comparePosition(change, start) <= 0) {
        model = change.model;
        continue;
      }
      if (comparePosition(change, end) >= 0) break;
      if (change.model === model) continue;
      ranges.push({ model, start, end: positionOf(change), locator });
      start = positionOf(change);
      model = change.model;
      locator = { ...change.locator, target: characterId };
    }
    if (comparePosition(start, end) < 0) ranges.push({ model, start, end, locator });
    return ranges;
  }
}

function positionOf(position: PerformanceScenePosition): PerformanceScenePosition {
  return { time: position.time, statementOrder: position.statementOrder, companionOrder: position.companionOrder };
}

function companionTime(parent: SceneStatement, companion: Pick<DialogueCompanion, 'anchor' | 'offset'>): number {
  return parent.time + (companion.anchor === 'end' && parent.type === 'dialogue' ? parent.params.durationSeconds : 0) + companion.offset;
}

function characterTarget(source: SceneStatement | DialogueCompanion): string | undefined {
  switch (source.type) {
    case 'characterPresence':
    case 'characterTransform': return source.params.id;
    case 'characterPerformance': return source.params.target;
    case 'dialogue': return source.params.speakerId;
    default: return undefined;
  }
}

function resolveTarget(target: string, speakerId?: string): string | undefined {
  return target === '$speaker' ? speakerId : target;
}

function locatorKey(locator: SemanticAuthoringLocator): string {
  return JSON.stringify([locator.statementId, locator.kind === 'companion' ? locator.companionId : null]);
}

function comparePosition(left: PerformanceScenePosition, right: PerformanceScenePosition): number {
  return left.time - right.time || left.statementOrder - right.statementOrder || left.companionOrder - right.companionOrder;
}

function validIndex(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index <= length;
}

function validTime(time: number): boolean {
  return Number.isFinite(time) && time >= 0;
}

function failure(reason: Extract<PerformanceSceneResolution, { ok: false }>['reason']): PerformanceSceneResolution {
  return { ok: false, reason };
}
