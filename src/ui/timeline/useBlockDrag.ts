import type React from 'react';
import { usePlaybackAdapter, useDocumentStore } from '../context/AppContext';
import { emitTimelineInteractionFeedback, resolveTrackSnap } from './timelineInteractionFeedback';
import { buildSemanticTimelineReadModel } from './semanticTimelineReadModel';
import { createTrackPreview, type SetTrackTransientStates } from './transientCommit';
import { useTimelinePointerGesture } from './useTimelinePointerGesture';

interface BlockDragOptions {
  blockRefs: React.RefObject<Map<string, HTMLElement>>;
  pps: number;
  onDrag: (id: string, newTime: number, updates?: Array<{ id: string; time: number }>) => void | Promise<unknown>;
  setTransientStates: SetTrackTransientStates;
  getSnapTargets: (id: string, excludeIds?: Record<string, boolean>) => number[];
  getDragGroup?: (id: string, initialTime: number) => Array<{ id: string; initialTime: number }>;
}

export function useBlockDrag({
  blockRefs,
  pps,
  onDrag,
  setTransientStates,
  getSnapTargets,
  getDragGroup,
}: BlockDragOptions) {
  const playbackAdapter = usePlaybackAdapter();
  const documentStore = useDocumentStore();
  const beginGesture = useTimelinePointerGesture();

  const startDrag = (event: PointerEvent, id: string) => {
    const items = buildSemanticTimelineReadModel(
      documentStore.getCurrentSceneDocumentSnapshot(),
      documentStore.getCompiledSceneSnapshot(),
    );
    const item = items.find(candidate => candidate.id === id);
    if (!item) return;
    const initialTime = item.time;
    const blocks = getDragGroup?.(id, initialTime) ?? [{ id, initialTime }];
    const edges = getSnapTargets(id);
    const preview = createTrackPreview(blockRefs, pps, setTransientStates);
    const feedback = (phase: 'start' | 'update' | 'end', pointer: PointerEvent, time: number, snapTime: number | null = null) => {
      emitTimelineInteractionFeedback({
        kind: 'drag', phase, pointerX: pointer.clientX, pointerY: pointer.clientY,
        time, deltaTime: time - initialTime, count: 1, snapTime,
      });
    };

    const setDragging = (active: boolean) => {
      for (const block of blocks) blockRefs.current?.get(block.id)?.classList.toggle('is-dragging', active);
    };
    setDragging(true);
    feedback('start', event, initialTime);
    let time = initialTime;
    const cancel = () => {
      setDragging(false);
      preview.cancel();
      emitTimelineInteractionFeedback(null);
    };

    return {
      move(pointer: PointerEvent, dx: number) {
        const snap = resolveTrackSnap(initialTime, dx, pps, pointer.shiftKey, () =>
          [playbackAdapter.getCurrentTime(), ...edges]);
        time = Math.max(0, snap.value);
        preview.update(Object.fromEntries(blocks.map(block => [
          block.id, { time: Math.max(0, block.initialTime + (time - initialTime)) },
        ])));
        feedback('update', pointer, time, snap.kind === 'magnetic' ? time : null);
      },
      commit(pointer: PointerEvent) {
        const committedTime = Number(time.toFixed(1));
        if (time === initialTime || committedTime === initialTime) return cancel();
        setDragging(false);
        const updates = blocks.map(block => ({
          id: block.id,
          time: Math.max(0, Number((block.initialTime + (committedTime - initialTime)).toFixed(1))),
        }));
        feedback('end', pointer, committedTime);
        preview.commit(
          Object.fromEntries(updates.map(update => [update.id, { time: update.time }])),
          () => onDrag(id, committedTime, updates),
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
