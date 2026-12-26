import { resolveCharacterExitDuration } from './CharacterAnimationContract';
import type { RuntimeTimelineAction } from './RuntimeTimelineScene';

const PERFORMANCE_ACTIONS = new Set(['playMotion', 'setExpression', 'characterLookAt', 'characterBlink']);

function entityKey({ action, params }: RuntimeTimelineAction): string | undefined {
  const id = params?.id;
  if (typeof id !== 'string' || !id) return;
  switch (action) {
    case 'addCharacter':
    case 'removeCharacter':
    case 'transformCharacter':
    case 'setCharacterRimLight':
      return `character:${id}`;
    case 'addImage':
    case 'removeImage':
    case 'transformImage':
      return `image:${id}`;
    case 'addTextLayer':
    case 'removeTextLayer':
    case 'transformTextLayer':
      return `text:${id}`;
    default:
      return PERFORMANCE_ACTIONS.has(action) ? `character:${id}` : undefined;
  }
}

type Timeline = readonly RuntimeTimelineAction[];

// Prepared scenes own immutable action arrays. Reuse the same order for every
// playback/seek frame and bake sample; a scene edit supplies a fresh array.
const orderedTimelines = new WeakMap<Timeline, Timeline>();

export function orderRuntimeTimelineActions(timeline: Timeline): Timeline {
  const cached = orderedTimelines.get(timeline);
  if (cached) return cached;
  const sorted = [...timeline].sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

  // Defer state to the next creation of the same entity at this instant.
  // A removal ends that search so outgoing cues stay with the old model.
  const nextAdd = new Map<string, number>();
  const deferred = new Map<number, RuntimeTimelineAction[]>();
  const skip = new Set<number>();
  for (let i = sorted.length - 1; i >= 0; i--) {
    const action = sorted[i];
    if ((action.time ?? 0) !== (sorted[i + 1]?.time ?? 0)) nextAdd.clear();
    const key = entityKey(action);
    if (!key) continue;
    if (action.action.startsWith('add')) {
      nextAdd.set(key, i);
    } else if (action.action.startsWith('remove')) {
      nextAdd.delete(key);
    } else {
      const target = nextAdd.get(key);
      if (target === undefined) continue;
      const queue = deferred.get(target) ?? [];
      queue.push(action);
      deferred.set(target, queue);
      skip.add(i);
    }
  }

  // Only Live2D performance requires a present character. Lighting and other
  // visual tracks may begin off stage and continue through the entrance.
  const presentUntil = new Map<string, number>();
  const ordered: RuntimeTimelineAction[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (skip.has(i)) continue;
    const action = sorted[i];
    const rawId = action.params?.id;
    const id = typeof rawId === 'string' && rawId ? rawId : undefined;
    const time = action.time ?? 0;
    if (action.action === 'addCharacter' && id) {
      presentUntil.set(id, Infinity);
    } else if (action.action === 'removeCharacter' && id && presentUntil.has(id)) {
      const end = time + resolveCharacterExitDuration(action.params);
      presentUntil.set(id, Math.min(presentUntil.get(id)!, end));
    } else if (PERFORMANCE_ACTIONS.has(action.action) && (!id || time >= (presentUntil.get(id) ?? -Infinity))) {
      continue;
    }
    ordered.push(action);
    const afterAdd = deferred.get(i);
    if (afterAdd) ordered.push(...afterAdd.reverse());
  }
  orderedTimelines.set(timeline, ordered);
  return ordered;
}
