import { useId, useLayoutEffect, useMemo } from 'react';
import { useVirtualSelectOptions } from '../../hooks/useVirtualSelectOptions';
import type { PerformanceItem } from '../performanceBrowserModel';
import { IconCheck } from '../../icons';

export function PerformanceResourceList({ items, selected, onSelect, loading, checked, onToggle, emptyMessage }: {
  items: readonly PerformanceItem[]; selected?: string; onSelect: (item: PerformanceItem) => void; loading: boolean;
  emptyMessage?: string; checked?: ReadonlySet<string>; onToggle?: (item: PerformanceItem) => void;
}) {
  const id = useId();
  const rows = useMemo(() => {
    const result: ({ type: 'group'; name: string; count: number; description?: string } | { type: 'item'; item: PerformanceItem; description: string; position: number })[] = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (index === 0 || items[index - 1].group !== item.group) {
        let end = index + 1; while (end < items.length && items[end].group === item.group) end++;
        result.push({ type: 'group', name: item.browseOnly ? '独立文件（仅预览）' : item.group, count: end - index });
      }
      result.push({ type: 'item', item, position: index + 1, description: item.description || '未写说明' });
    }
    return result;
  }, [items]);
  const activeIndex = rows.findIndex(row => row.type === 'item' && row.item.id === selected);
  const virtual = useVirtualSelectOptions(rows, activeIndex, !loading);
  useLayoutEffect(() => {
    if (!virtual.virtualized && activeIndex >= 0) document.getElementById(`${id}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, id, virtual.virtualized]);
  const duplicates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
    return counts;
  }, [items]);
  // Group blocks span their virtual rows, keeping headers sticky within their own group.
  const groups = useMemo(() => rows.flatMap((row, index) => row.type === 'group' ? [{ row, index, end: rows.findIndex((next, at) => at > index && next.type === 'group') }] : [])
    .map(group => ({ ...group, end: group.end < 0 ? rows.length : group.end })), [rows]);
  return <div className="performance-library__resource-list" ref={virtual.setElement} onScroll={virtual.onScroll}
    role="listbox" aria-label="动作与表情资源" aria-busy={loading} tabIndex={0}
    aria-multiselectable={onToggle ? true : undefined} data-selecting={!!onToggle || undefined}
    aria-activedescendant={activeIndex >= 0 ? `${id}-${activeIndex}` : undefined}
    onKeyDown={event => {
      if (loading || event.nativeEvent.isComposing) return;
      if (onToggle && event.key === ' ' && selected) {
        const item = items.find(item => item.id === selected);
        if (item) { event.preventDefault(); onToggle(item); }
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || !items.length) return;
      event.preventDefault();
      const current = items.findIndex(item => item.id === selected);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)));
      onSelect(items[index]);
    }}>
    {loading ? <div className="performance-library__skeleton" role="status" aria-label="正在读取资源目录">{Array.from({ length: 7 }, (_, index) => <div key={index} />)}</div>
      : !items.length ? <p className="settings-dialog__message performance-library__empty">{emptyMessage ?? '没有匹配的资源。调整搜索或说明筛选。'}</p>
      : groups.map(group => <div className="performance-library__resource-group" key={group.index} role="group" aria-label={group.row.name}
        style={virtual.virtualized ? { height: virtual.offsets[group.end] - virtual.offsets[group.index], position: 'relative' } : undefined}>
        <div className="performance-library__group-heading" data-option-index={group.index}>
          <span>{group.row.name}</span><span>{group.row.count}</span>
        </div>
        {(virtual.virtualized ? virtual.indices : Array.from({ length: group.end - group.index - 1 }, (_, index) => group.index + index + 1))
          .filter(index => index > group.index && index < group.end).map(index => {
            const row = rows[index]; if (row.type !== 'item') return null;
            const item = row.item;
            return <div key={item.id} id={`${id}-${index}`} role="option" aria-selected={onToggle ? checked?.has(item.id) ?? false : selected === item.id}
              aria-label={item.name} aria-posinset={row.position} aria-setsize={items.length} data-option-index={index} className="performance-library__resource-row"
              style={virtual.virtualized ? { position: 'absolute', top: virtual.offsets[index] - virtual.offsets[group.index], left: 0, right: 0 } : undefined}
              onClick={event => { event.currentTarget.closest<HTMLElement>('[role="listbox"]')?.focus(); onSelect(item); onToggle?.(item); }}>
              {onToggle && <span className="performance-library__selection" aria-hidden="true">{checked?.has(item.id) && <IconCheck width={12} height={12} />}</span>}
              <strong title={item.name}>{item.name}</strong>
              {duplicates.get(item.name)! > 1 && <code title={item.sourceKey}>{item.sourceKey}</code>}
              <span title={item.description} data-empty={!item.description || undefined}>{item.description || '未写说明'}</span>
            </div>;
          })}
      </div>)}
  </div>;
}
