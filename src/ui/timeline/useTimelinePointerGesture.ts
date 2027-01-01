import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

const DRAG_THRESHOLD_PX = 6;
const TOUCH_DRAG_THRESHOLD_PX = 10;

interface ActiveGesture {
  move: (event: PointerEvent, dx: number) => void;
  commit: (event: PointerEvent) => void;
  cancel: () => void;
}

interface GestureOptions {
  target: HTMLElement;
  axis?: 'horizontal' | 'both';
  start: (event: PointerEvent) => ActiveGesture | undefined;
  tap?: () => void;
}

/** Keep presses cheap. Only an intentional move can start a preview or an edit. */
export function useTimelinePointerGesture() {
  const cancelCurrent = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelCurrent.current?.(), []);

  return (down: ReactPointerEvent, { target, axis = 'horizontal', start, tap }: GestureOptions) => {
    if (down.button !== 0 || (down.pointerType === 'touch' && !down.isPrimary)) return;
    cancelCurrent.current?.();
    const { pointerId, clientX, clientY } = down;
    const threshold = down.pointerType === 'touch' ? TOUCH_DRAG_THRESHOLD_PX : DRAG_THRESHOLD_PX;
    const listeners = new AbortController();
    const { signal } = listeners;
    let active: ActiveGesture | undefined;

    const cleanup = () => {
      listeners.abort();
      cancelCurrent.current = null;
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    };
    const cancel = () => {
      cleanup();
      active?.cancel();
    };
    cancelCurrent.current = cancel;

    window.addEventListener('pointermove', (event) => {
      if (event.pointerId !== pointerId) return;
      const dx = event.clientX - clientX;
      if (!active) {
        const dy = axis === 'both' ? event.clientY - clientY : 0;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < threshold) return;
        active = start(event);
        if (!active) return cleanup();
        try {
          target.setPointerCapture(pointerId);
        } catch {
          // Synthetic pointer events can still be followed on window.
        }
      }
      // Include the distance travelled before activation, even on a one-move drag.
      active.move(event, dx);
    }, { signal });
    window.addEventListener('pointerup', (event) => {
      if (event.pointerId !== pointerId) return;
      cleanup();
      if (active) active.commit(event);
      else tap?.();
    }, { signal });
    window.addEventListener('pointercancel', (event) => {
      if (event.pointerId === pointerId) cancel();
    }, { signal });
    target.addEventListener('lostpointercapture', (event) => {
      if (event.pointerId === pointerId && event.target === target) cancel();
    }, { signal });
    window.addEventListener('blur', cancel, { signal });
    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }, { signal, capture: true });
  };
}
