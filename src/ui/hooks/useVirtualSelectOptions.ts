import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

const VIRTUALIZE_AFTER = 100;
const OVERSCAN = 4;
const FALLBACK_VIEWPORT_HEIGHT = 360;

/** Keep long, wrapping option lists bounded without discarding searchable choices. */
export function useVirtualSelectOptions(
  options: readonly { id?: string; description?: string }[], activeIndex: number, open: boolean, resetKey?: string | number,
) {
  const virtualized = options.length > VIRTUALIZE_AFTER;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: FALLBACK_VIEWPORT_HEIGHT });
  const heightsRef = useRef(new Map<string | number, number>());
  const [measurementVersion, setMeasurementVersion] = useState(0);
  const offsets = useMemo(() => {
    void measurementVersion;
    const heights = heightsRef.current;
    const result = [0];
    options.forEach((option, index) => {
      const key = option.id ?? index;
      result.push(result[index] + (heights.get(key) ?? (option.description ? 54 : 36)));
    });
    return result;
  }, [options, measurementVersion]);
  const totalHeight = offsets[options.length];
  const followActive = useRef(true);
  const prevOpen = useRef(false);
  const prevResetKey = useRef(resetKey);
  const prevOptions = useRef(options);
  const prevActiveIndex = useRef(activeIndex);

  const updateViewport = useCallback(() => {
    if (!element) return;
    const top = element.scrollTop;
    const height = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
    setViewport(current => current.top === top && current.height === height ? current : { top, height });
  }, [element]);

  useLayoutEffect(() => {
    if (!element || !open || !virtualized) return;
    updateViewport();
    let width = element.clientWidth;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (width !== element.clientWidth) {
        width = element.clientWidth;
        heightsRef.current.clear();
        setMeasurementVersion(version => version + 1);
      }
      updateViewport();
    });
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [element, open, virtualized, updateViewport]);

  // When resetKey is supplied, only reset scroll to top on fresh open or resetKey change;
  // mutations within the same list clamp scrollTop instead of snapping back to 0.
  // Legacy 3-argument callers (resetKey === undefined) keep reset-on-options-change behavior.
  useLayoutEffect(() => {
    const opening = open && !prevOpen.current;
    const keyChanged = prevResetKey.current !== resetKey;
    const optionsChanged = prevOptions.current !== options;
    prevOpen.current = open;
    prevResetKey.current = resetKey;
    prevOptions.current = options;

    const shouldResetForChange = resetKey === undefined ? optionsChanged : keyChanged;
    if (shouldResetForChange && heightsRef.current.size > 0) {
      heightsRef.current.clear();
      setMeasurementVersion(version => version + 1);
    }
    if (!element || !open || !virtualized) return;
    if (opening || shouldResetForChange) {
      element.scrollTop = 0;
      followActive.current = true;
      updateViewport();
    } else {
      const height = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
      const maxScroll = Math.max(0, totalHeight - height);
      if (element.scrollTop > maxScroll) {
        element.scrollTop = maxScroll;
      }
      updateViewport();
    }
  }, [element, open, virtualized, resetKey, options, totalHeight, updateViewport]);

  useLayoutEffect(() => {
    if (prevActiveIndex.current !== activeIndex) {
      prevActiveIndex.current = activeIndex;
      followActive.current = true;
    }
  }, [activeIndex]);

  useLayoutEffect(() => {
    if (!element || !open || !virtualized || !options[activeIndex] || !followActive.current) return;
    const top = offsets[activeIndex];
    const bottom = offsets[activeIndex + 1];
    const height = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + height) element.scrollTop = bottom - height;
    updateViewport();
  }, [activeIndex, element, open, options, virtualized, offsets, updateViewport]);

  const onScroll = useCallback(() => {
    // Once the user scrolls, measuring newly revealed rows must not pull them
    // back to an old keyboard selection. Navigation resumes following it.
    followActive.current = false;
    updateViewport();
  }, [updateViewport]);

  const indices = useMemo(() => {
    if (!virtualized) return options.map((_, index) => index);
    const atOffset = (offset: number) => {
      let low = 0;
      let high = options.length - 1;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (offsets[mid + 1] <= offset) low = mid + 1;
        else high = mid;
      }
      return low;
    };
    const start = Math.max(0, atOffset(viewport.top) - OVERSCAN);
    const end = Math.min(options.length, atOffset(viewport.top + viewport.height) + OVERSCAN + 1);
    const result = Array.from({ length: end - start }, (_, index) => start + index);
    // Keep aria-activedescendant and focused preview controls mounted while scrolling.
    if (options[activeIndex] && (activeIndex < start || activeIndex >= end)) result.push(activeIndex);
    return result.sort((a, b) => a - b);
  }, [activeIndex, offsets, options, viewport, virtualized]);

  useLayoutEffect(() => {
    if (!element || !open || !virtualized) return;
    const rows = element.querySelectorAll<HTMLElement>('[data-option-index]');
    const measure = () => {
      let changed = false;
      const heights = heightsRef.current;
      rows.forEach(row => {
        const index = Number(row.dataset.optionIndex);
        const option = options[index];
        if (!option) return;
        const key = option.id ?? index;
        const height = row.getBoundingClientRect().height;
        if (height > 0 && heights.get(key) !== height + 2) {
          heights.set(key, height + 2);
          changed = true;
        }
      });
      if (changed) setMeasurementVersion(version => version + 1);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    rows.forEach(row => observer?.observe(row));
    return () => observer?.disconnect();
  }, [element, indices, options, open, virtualized]);

  return { virtualized, indices, offsets, totalHeight, setElement, onScroll };
}
