import type React from 'react';
import { usePlaybackAdapter, useDocumentStore } from '../context/AppContext';
import type { TimelineAction } from './semanticTimelineTypes';
import { buildSemanticTimelineReadModel } from './semanticTimelineReadModel';
import { emitTimelineInteractionFeedback, resolveTrackSnap } from './timelineInteractionFeedback';
import { createTrackPreview, type SetTrackTransientStates, type TrackTransientStates } from './transientCommit';
import { useTimelinePointerGesture } from './useTimelinePointerGesture';

interface BatchDragOptions {
  blockRefs: React.RefObject<Map<string, HTMLElement>>;
  selectedIds: Record<string, boolean>;
  pps: number;
  onBatchDrag: (updates: Array<{ id: string; time: number }>) => void | Promise<unknown>;
  setTransientStates: SetTrackTransientStates;
  getSnapTargets: (id: string, excludeIds?: Record<string, boolean>) => number[];
}

export type BatchDragBlock = { id: string; initialTime: number; el?: HTMLElement };

export function collectSelectedBatchDragBlocks(
  selectedIds: Record<string, boolean>,
  timeline: TimelineAction[] | undefined,
  getElement: (id: string) => HTMLElement | undefined,
): BatchDragBlock[] {
  if (!timeline) return [];

  const actionById = new Map<string, TimelineAction>();
  for (const action of timeline) {
    if (action._id) actionById.set(action._id, action);
  }

  const blocks: BatchDragBlock[] = [];
  for (const id of Object.keys(selectedIds)) {
    if (!selectedIds[id]) continue;
    const action = actionById.get(id);
    if (!action) continue;
    blocks.push({
      id,
      initialTime: action.time ?? 0,
      el: getElement(id),
    });
  }

  return blocks;
}

export function constrainBatchDeltaTime(blocks: BatchDragBlock[], deltaTime: number): number {
  if (blocks.length === 0) return deltaTime;

  let minInitialTime = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    minInitialTime = Math.min(minInitialTime, block.initialTime);
  }

  return Math.max(deltaTime, -minInitialTime);
}

export function buildBatchDragUpdates(blocks: BatchDragBlock[], deltaTime: number): Array<{ id: string; time: number }> {
  const constrainedDeltaTime = constrainBatchDeltaTime(blocks, deltaTime);
  return blocks.map((block) => ({
    id: block.id,
    time: Math.max(0, parseFloat((block.initialTime + constrainedDeltaTime).toFixed(1))),
  }));
}

export function useBatchDrag({
  blockRefs,
  selectedIds,
  pps,
  onBatchDrag,
  setTransientStates,
  getSnapTargets,
}: BatchDragOptions) {
  const playbackAdapter = usePlaybackAdapter();
  const documentStore = useDocumentStore();
  const beginGesture = useTimelinePointerGesture();

  const startDrag = (event: PointerEvent, leadId: string) => {
    const items = buildSemanticTimelineReadModel(
      documentStore.getCurrentSceneDocumentSnapshot(),
      documentStore.getCompiledSceneSnapshot(),
    );
    const blocks = collectSelectedBatchDragBlocks(
      selectedIds, items.map(item => item.displayAction), id => blockRefs.current?.get(id),
    );
    const lead = blocks.find(block => block.id === leadId);
    if (!lead) return;

    const edges = getSnapTargets(leadId, selectedIds);
    const preview = createTrackPreview(blockRefs, pps, setTransientStates);
    const feedback = (phase: 'start' | 'update' | 'end', pointer: PointerEvent, deltaTime: number, snapTime: number | null = null) => {
      emitTimelineInteractionFeedback({
        kind: 'batch-drag', phase, pointerX: pointer.clientX, pointerY: pointer.clientY,
        time: lead.initialTime + deltaTime, deltaTime, count: blocks.length, snapTime,
      });
    };

    const setDragging = (active: boolean) => {
      for (const block of blocks) block.el?.classList.toggle('is-dragging', active);
    };
    setDragging(true);
    feedback('start', event, 0);
    let delta = 0;
    const cancel = () => {
      setDragging(false);
      preview.cancel();
      emitTimelineInteractionFeedback(null);
    };

    return {
      move(pointer: PointerEvent, dx: number) {
        // Snap only the lead, then constrain the whole group against time zero.
        const snap = resolveTrackSnap(lead.initialTime, dx, pps, pointer.shiftKey, () =>
          [playbackAdapter.getCurrentTime(), ...edges]);
        delta = constrainBatchDeltaTime(blocks, snap.delta);
        const states: TrackTransientStates = {};
        for (const block of blocks) states[block.id] = { time: block.initialTime + delta };
        preview.update(states);
        feedback('update', pointer, delta, snap.kind === 'magnetic' && delta === snap.delta ? snap.value : null);
      },
      commit(pointer: PointerEvent) {
        const updates = buildBatchDragUpdates(blocks, delta);
        if (!delta || updates.every((update, index) => update.time === blocks[index].initialTime)) return cancel();
        setDragging(false);
        feedback('end', pointer, delta);
        preview.commit(
          Object.fromEntries(updates.map(update => [update.id, { time: update.time }])),
          () => onBatchDrag(updates),
        );
      },
      cancel,
    };
  };

  const handlePointerDown = (event: React.PointerEvent, id: string, tap?: () => void) => {
    const target = blockRefs.current?.get(id);
    if (!target || event.button !== 0) return;
    event.stopPropagation();
    beginGesture(event, { target, tap, start: pointer => startDrag(pointer, id) });
  };

  return { handlePointerDown };
}
