import type React from 'react';
import { usePlaybackAdapter, useDocumentStore } from '../context/AppContext';
import { emitTimelineInteractionFeedback, resolveTrackSnap } from './timelineInteractionFeedback';
import { buildSemanticTimelineReadModel } from './semanticTimelineReadModel';
import { createTrackPreview, type SetTrackTransientStates, type TrackTransientState } from './transientCommit';
import { useTimelinePointerGesture } from './useTimelinePointerGesture';

interface BlockResizeOptions {
  blockRefs: React.RefObject<Map<string, HTMLElement>>;
  pps: number;
  onResize?: (id: string, newDuration: number) => void | Promise<unknown>;
  setTransientStates: SetTrackTransientStates;
  getSnapTargets: (id: string, excludeIds?: Record<string, boolean>) => number[];
  getInitialRange?: (id: string) => { time: number; duration: number } | undefined;
  getMinimumDuration?: (id: string) => number | undefined;
  getRelatedResizeStates?: (
    id: string,
    initialTime: number,
    duration: number,
  ) => Record<string, TrackTransientState>;
}

export function useBlockResize({
  blockRefs,
  pps,
  onResize,
  setTransientStates,
  getSnapTargets,
  getInitialRange,
  getMinimumDuration,
  getRelatedResizeStates,
}: BlockResizeOptions) {
  const playbackAdapter = usePlaybackAdapter();
  const documentStore = useDocumentStore();
  const beginGesture = useTimelinePointerGesture();

  const startResize = (event: PointerEvent, id: string, target: HTMLElement) => {
    const initialRange = getInitialRange?.(id);
    const semanticItems = initialRange ? [] : buildSemanticTimelineReadModel(
      documentStore.getCurrentSceneDocumentSnapshot(),
      documentStore.getCompiledSceneSnapshot(),
    );
    const semanticItem = semanticItems.find((item) => item.id === id);
    if (!initialRange && !semanticItem) return;
    const initialTime = initialRange?.time ?? semanticItem!.time;
    const initialDuration = initialRange?.duration
      ?? (semanticItem!.durationSeconds || semanticItem!.displayAction.params.duration || 1);
    const minimumDuration = Math.max(0.1, getMinimumDuration?.(id) ?? 0.1);
    const edges = getSnapTargets(id).filter(time => time > initialTime).map(time => time - initialTime);
    const preview = createTrackPreview(blockRefs, pps, setTransientStates);
    const statesFor = (duration: number) => ({
      ...getRelatedResizeStates?.(id, initialTime, duration),
      [id]: { duration },
    });
    const feedback = (phase: 'start' | 'update' | 'end', pointer: PointerEvent, duration: number, snapTime: number | null = null) => {
      emitTimelineInteractionFeedback({
        kind: 'resize', phase, pointerX: pointer.clientX, pointerY: pointer.clientY,
        time: initialTime, duration, endTime: initialTime + duration, snapTime,
      });
    };

    target.classList.add('is-resizing');
    feedback('start', event, initialDuration);
    let duration = initialDuration;
    const cancel = () => {
      target.classList.remove('is-resizing');
      preview.cancel();
      emitTimelineInteractionFeedback(null);
    };

    return {
      move(pointer: PointerEvent, dx: number) {
        const snap = resolveTrackSnap(initialDuration, dx, pps, pointer.shiftKey, () => {
          const playhead = playbackAdapter.getCurrentTime() - initialTime;
          return playhead > 0 ? [playhead, ...edges] : edges;
        });
        duration = Math.max(minimumDuration, snap.value);
        preview.update(statesFor(duration));
        const snapped = snap.kind === 'magnetic' && duration === snap.value;
        feedback('update', pointer, duration, snapped ? initialTime + duration : null);
      },
      commit(pointer: PointerEvent) {
        const committedDuration = Math.max(minimumDuration, Number(duration.toFixed(1)));
        if (duration === initialDuration || committedDuration === initialDuration) return cancel();
        target.classList.remove('is-resizing');
        feedback('end', pointer, committedDuration);
        preview.commit(statesFor(committedDuration), () => onResize?.(id, committedDuration));
      },
      cancel,
    };
  };

  const handlePointerDown = (event: React.PointerEvent, id: string) => {
    const target = blockRefs.current?.get(id);
    if (!target || event.button !== 0) return;
    event.stopPropagation();
    beginGesture(event, { target, start: pointer => startResize(pointer, id, target) });
  };

  return { handlePointerDown };
}
