import React from 'react';
import { resolveMarqueeRect, resolveMarqueeSelection } from '../../services/timeline-interaction/TimelineMarqueeResolver';
import { useTimelinePointerGesture } from './useTimelinePointerGesture';

interface MarqueeSelectionOptions {
  areaRef: React.RefObject<HTMLDivElement | null>;
  marqueeRef: React.RefObject<HTMLDivElement | null>;
  getBlockGeometries: () => ReadonlyArray<BlockGeometry>;
  onSelect: (ids: string[], isMulti?: boolean) => void;
}

export interface BlockGeometry {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export function useMarqueeSelection({
  areaRef,
  marqueeRef,
  getBlockGeometries,
  onSelect,
}: MarqueeSelectionOptions) {
  const beginGesture = useTimelinePointerGesture();

  const handlePointerDown = (event: React.PointerEvent) => {
    const target = event.target as HTMLElement;
    const area = areaRef.current;
    if (!area || !area.contains(target) || event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (target.closest('.track-block, .timeline-ruler, .playhead-handle, .playhead-line, .track-label')) return;

    const { clientX, clientY } = event;
    beginGesture(event, {
      target: area,
      axis: 'both',
      tap: () => onSelect([], false),
      start() {
        const overlay = marqueeRef.current;
        if (!overlay) return;
        const rect = area.getBoundingClientRect();
        const start = { x: clientX - rect.left, y: clientY - rect.top };
        const position = (pointer: PointerEvent) => ({ x: pointer.clientX - rect.left, y: pointer.clientY - rect.top });
        const blocks = getBlockGeometries();
        const hide = () => { overlay.style.display = 'none'; };

        return {
          move(pointer) {
            const bounds = resolveMarqueeRect(start, position(pointer));
            overlay.style.display = 'block';
            overlay.style.left = `${bounds.xMin}px`;
            overlay.style.top = `${bounds.yMin}px`;
            overlay.style.width = `${bounds.xMax - bounds.xMin}px`;
            overlay.style.height = `${bounds.yMax - bounds.yMin}px`;
          },
          commit(pointer) {
            hide();
            onSelect(resolveMarqueeSelection({ start, end: position(pointer), blocks }), false);
          },
          cancel: hide,
        };
      },
    });
  };

  return { handlePointerDown };
}
