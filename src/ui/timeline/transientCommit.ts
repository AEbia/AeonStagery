import { startTransition, type Dispatch, type SetStateAction } from 'react';

/**
 * Transient overlay for a timeline block. `time`/`duration` override the
 * block's layout for as long as the entry exists, while the underlying
 * document still holds the pre-commit values.
 */
export type TrackTransientState = {
  time?: number;
  duration?: number;
};

export type TrackTransientStates = Record<string, TrackTransientState>;

export type SetTrackTransientStates = Dispatch<SetStateAction<TrackTransientStates>>;

function clearMatchingStates(setStates: SetTrackTransientStates, expected: TrackTransientStates) {
  setStates((prev) => {
    let next: TrackTransientStates | null = null;
    for (const [id, state] of Object.entries(expected)) {
      if (prev[id] !== state) continue;
      if (!next) next = { ...prev };
      delete next[id];
    }
    return next ?? prev;
  });
}

/** Paint immediately, then let React recompute lanes and relationships. */
export function createTrackPreview(
  blockRefs: React.RefObject<Map<string, HTMLElement>>,
  pps: number,
  setStates: SetTrackTransientStates,
) {
  const originals = new Map<HTMLElement, { left: string; width: string }>();
  let latest: TrackTransientStates = {};

  return {
    update(states: TrackTransientStates) {
      for (const [id, state] of Object.entries(states)) {
        const el = blockRefs.current?.get(id);
        if (!el) continue;
        if (!originals.has(el)) originals.set(el, { left: el.style.left, width: el.style.width });
        if (state.time !== undefined) el.style.left = `${state.time * pps}px`;
        if (state.duration !== undefined) el.style.width = `${Math.max(4, state.duration * pps)}px`;
      }
      latest = states;
      startTransition(() => setStates(prev => ({ ...prev, ...states })));
    },
    cancel() {
      // React may not have rendered the preview yet. Restore the actual pre-drag
      // geometry, including lifecycle padding and any attached companions.
      for (const [el, style] of originals) Object.assign(el.style, style);
      clearMatchingStates(setStates, latest);
    },
    commit(pinned: TrackTransientStates, runCommit: () => unknown) {
      setStates(prev => ({ ...prev, ...pinned }));
      pinTransientUntilCommitSettles(setStates, pinned, runCommit);
    },
  };
}

/**
 * Runs a commit while the given transient block overlays stay pinned until
 * the commit settles, then clears exactly the entries that were pinned.
 *
 * Timeline authoring commits are asynchronous: they flow through the serial
 * authoring queue → document coordinator → scene pipeline before the
 * document store is replaced. Clearing a transient synchronously at drop
 * would therefore re-render the affected block(s) at their stale document
 * time for the frames between drop and commit — the visible "jump back to
 * the original position, then jump to the target" flicker.
 *
 * `pinned` maps block ids to the transient values already applied for this
 * commit (callers must set them before calling). When `runCommit` settles,
 * only the original entry objects are cleared. A newer gesture may have
 * snapped to the same numeric value while waiting for the previous edit.
 *
 * A synchronous `runCommit` return (commit skipped, e.g. by the offline
 * gate) clears immediately; a rejected promise also clears (block snaps
 * back, which is the correct outcome when the edit did not commit).
 * A slow projection is still pending, so elapsed time cannot release a pin.
 */
export function pinTransientUntilCommitSettles(
  setTransientStates: SetTrackTransientStates,
  pinned: TrackTransientStates,
  runCommit: () => unknown,
): void {
  const clear = () => clearMatchingStates(setTransientStates, pinned);

  let result: unknown;
  try {
    result = runCommit();
  } catch (error) {
    clear();
    throw error;
  }

  if (result && typeof (result as Promise<unknown>).then === 'function') {
    (result as Promise<unknown>).then(clear, clear);
  } else {
    clear();
  }
}
