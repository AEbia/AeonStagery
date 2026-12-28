import { useId, useMemo, useState, type DragEvent, type MouseEvent } from 'react';
import type { PerformanceKind } from '../../../services/live2d/PerformancePackage';
import { IconChevronLeft, IconChevronRight, IconPlay } from '../../icons';
import { useVirtualSelectOptions } from '../../hooks/useVirtualSelectOptions';
import type { PerformanceItem } from '../performanceBrowserModel';

export interface TransferRow {
  readonly id: string;
  readonly name: string;
  readonly sourceKey: string;
  readonly kind: PerformanceKind;
  readonly assignedTo?: string;
  readonly preview?: PerformanceItem;
}

/** Selection belongs to the visible rows, so hidden resources cannot move by accident. */
export function useTransferSelection(rows: readonly TransferRow[], fallbackActive = '') {
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [activeChoice, setActive] = useState('');
  const [anchor, setAnchor] = useState('');
  const selected = rows.filter(row => checked.has(row.id));
  const active = rows.some(row => row.id === activeChoice) ? activeChoice : fallbackActive;
  const activeIndex = rows.findIndex(row => row.id === active);
  const choose = (id: string, toggle = false, range = false) => {
    const index = rows.findIndex(row => row.id === id);
    const start = rows.findIndex(row => row.id === anchor);
    if (range && index >= 0 && start >= 0) {
      setChecked(new Set(rows.slice(Math.min(start, index), Math.max(start, index) + 1).map(row => row.id)));
    } else {
      setChecked(previous => {
        if (!toggle) return new Set([id]);
        const next = new Set(previous);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
      setAnchor(id);
    }
    setActive(id);
  };
  return {
    selected, active, activeIndex, choose,
    all: !!rows.length && selected.length === rows.length,
    toggleAll: () => setChecked(new Set(selected.length === rows.length ? [] : rows.map(row => row.id))),
    selectAll: () => setChecked(new Set(rows.map(row => row.id))),
    clear: () => setChecked(new Set()),
  };
}

export function PerformanceTransferList({ rows, side, selection, disabled, empty, resetKey, onMove, onPreview, onDragStart, onDragEnd }: {
  rows: readonly TransferRow[];
  side: 'source' | 'collected';
  selection: ReturnType<typeof useTransferSelection>;
  disabled: boolean;
  empty: string;
  resetKey?: string;
  onMove: (ids: readonly string[]) => void;
  onPreview: (item: PerformanceItem) => void;
  onDragStart: (event: DragEvent, ids: readonly string[]) => void;
  onDragEnd: () => void;
}) {
  const id = useId();
  // Description edits keep the row measurements and scroll position intact.
  const rowIdentity = JSON.stringify(rows.map(row => row.id));
  const sizes = useMemo(() => (JSON.parse(rowIdentity) as string[]).map(value => ({ id: value, description: ' ' })), [rowIdentity]);
  const virtual = useVirtualSelectOptions(sizes, selection.activeIndex, true, resetKey);
  const selectedIds = new Set(selection.selected.map(row => row.id));
  const focusRow = (event: MouseEvent, row: TransferRow) => {
    selection.choose(row.id, event.ctrlKey || event.metaKey, event.shiftKey);
    event.currentTarget.closest<HTMLElement>('[role="grid"]')?.focus();
  };
  return <>
    {rows.length > 0 && <div className="package-transfer__selection-bar">
      <label><input type="checkbox" aria-label={side === 'source' ? '全选待添加项' : '全选已添加项'}
        checked={selection.all} ref={element => { if (element) element.indeterminate = !!selection.selected.length && !selection.all; }}
        disabled={disabled} onChange={selection.toggleAll} />全选</label>
      {!!selection.selected.length && <span>已选 {selection.selected.length} 项</span>}
    </div>}
    <div ref={virtual.setElement} onScroll={virtual.onScroll} className="package-transfer__list" role="grid"
      aria-label={side === 'source' ? '待添加列表' : '已添加列表'} aria-rowcount={rows.length} aria-multiselectable="true" tabIndex={0}
      aria-activedescendant={selection.activeIndex >= 0 ? `${id}-${selection.activeIndex}` : undefined}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || disabled || event.nativeEvent.isComposing) return;
        const { key } = event;
        if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'a') {
          event.preventDefault(); selection.selectAll();
        } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key) && rows.length) {
          event.preventDefault();
          const index = key === 'Home' ? 0 : key === 'End' ? rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, selection.activeIndex + (key === 'ArrowDown' ? 1 : -1)));
          selection.choose(rows[index].id, false, event.shiftKey);
        } else if (key === ' ' && rows[selection.activeIndex]) {
          event.preventDefault(); selection.choose(rows[selection.activeIndex].id, true);
        } else if (key === 'Enter' || key === (side === 'source' ? 'ArrowRight' : 'ArrowLeft') || (side === 'collected' && key === 'Delete')) {
          const ids = selection.selected.length ? selection.selected.map(row => row.id) : rows[selection.activeIndex] ? [rows[selection.activeIndex].id] : [];
          if (ids.length) { event.preventDefault(); onMove(ids); }
        }
      }}>
      {!rows.length ? <div className="package-transfer__empty">{empty}</div>
        : <div className="package-transfer__rows" style={virtual.virtualized ? { height: virtual.totalHeight } : undefined}>
          {virtual.indices.map(index => {
            const row = rows[index];
            return <div id={`${id}-${index}`} key={row.id} data-option-index={index} role="row" aria-rowindex={index + 1}
              aria-selected={selectedIds.has(row.id)} data-active={selection.active === row.id || undefined} className="package-transfer__row"
              draggable={!disabled} onClick={event => { if (!disabled) focusRow(event, row); }}
              onDragStart={event => {
                if (disabled) { event.preventDefault(); return; }
                const ids = selectedIds.has(row.id) ? selection.selected.map(item => item.id) : [row.id];
                if (!selectedIds.has(row.id)) selection.choose(row.id);
                onDragStart(event, ids);
              }} onDragEnd={onDragEnd}
              style={virtual.virtualized ? { position: 'absolute', top: virtual.offsets[index], left: 0, right: 0 } : undefined}>
              <div role="gridcell" onClick={event => event.stopPropagation()}><input type="checkbox" aria-label={`选择${side === 'collected' ? '已添加 ' : ' '}${row.sourceKey}`}
                checked={selectedIds.has(row.id)} disabled={disabled} onChange={() => selection.choose(row.id, true)} /></div>
              <div role="gridcell" className="package-transfer__resource"><strong>{row.name}</strong><span title={row.sourceKey}>{row.kind === 'motion' ? '动作' : '表情'} · {row.sourceKey}{row.assignedTo ? ` · 已归入 ${row.assignedTo}` : ''}</span></div>
              <div role="gridcell" onClick={event => event.stopPropagation()}><button className="btn btn--icon" type="button"
                aria-label={`预览${side === 'collected' ? '已添加 ' : ' '}${row.sourceKey}`} title="预览" disabled={disabled || !row.preview}
                onClick={() => { if (row.preview) onPreview(row.preview); }}><IconPlay width={15} height={15} aria-hidden="true" /></button></div>
              <div role="gridcell" onClick={event => event.stopPropagation()}><button className="btn btn--icon package-transfer__row-move" type="button"
                aria-label={`${side === 'source' ? '添加' : '移除'} ${row.sourceKey}`} title={side === 'source' ? '添加' : '移除'} disabled={disabled} onClick={event => {
                  event.currentTarget.closest<HTMLElement>('[role="grid"]')?.focus(); onMove([row.id]);
                }}>
                {side === 'source' ? <IconChevronRight width={17} height={17} aria-hidden="true" /> : <IconChevronLeft width={17} height={17} aria-hidden="true" />}
              </button></div>
            </div>;
          })}
        </div>}
    </div>
  </>;
}
