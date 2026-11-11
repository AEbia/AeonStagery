import { useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import { FormSelect } from '../../FormSelect';
import { IconChevronLeft, IconChevronRight } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import type { PackageResourceCandidate } from '../performancePackageSelection';
import { PerformanceTransferList, useTransferSelection } from './PerformanceTransferList';

const TRANSFER_TYPE = 'application/x-aeon-performance-transfer';
type Side = 'source' | 'collected';

export function PerformancePackageTransfer({ candidates, entries, roleName, sourceControl, disabled, onAdd, onRemove, onDescription, onPreview, resolvePreview }: {
  candidates: readonly PackageResourceCandidate[];
  entries: readonly PerformancePackageDraftEntry[];
  roleName: string;
  sourceControl: ReactNode;
  disabled: boolean;
  onAdd: (items: readonly PackageResourceCandidate[]) => boolean;
  onRemove: (ids: readonly string[]) => void;
  onDescription: (id: string, description: string) => void;
  onPreview: (item: PerformanceItem) => void;
  resolvePreview: (entry: PerformancePackageDraftEntry) => PerformanceItem | undefined;
}) {
  const id = useId();
  const [search, setSearch] = useState('');
  const [collectedSearch, setCollectedSearch] = useState('');
  const [kind, setKind] = useState('all');
  const [collectedKind, setCollectedKind] = useState('all');
  const [prefix, setPrefix] = useState('');
  const [dropTarget, setDropTarget] = useState<Side>();
  const drag = useRef<{ side: Side; ids: readonly string[] } | null>(null);
  // Saving replaces model references with package references; collection identity stays the same.
  const assignedIdentity = JSON.stringify(entries.map(entry => JSON.stringify([entry.kind, entry.sourceKey])));
  const assigned = useMemo(() => new Set<string>(JSON.parse(assignedIdentity) as string[]), [assignedIdentity]);
  const prefixes = useMemo(() => {
    const result = new Set<string>();
    for (const item of candidates) {
      const segments = item.sourceKey.split('/');
      for (let length = 1; length < segments.length; length++) result.add(`${segments.slice(0, length).join('/')}/`);
    }
    return [...result].sort((a, b) => a.localeCompare(b));
  }, [candidates]);
  const effectivePrefix = prefixes.includes(prefix) ? prefix : '';
  const matches = (item: { kind: string; sourceKey: string; description?: string }) =>
    (kind === 'all' || item.kind === kind) && (!effectivePrefix || item.sourceKey.startsWith(effectivePrefix))
    && item.sourceKey.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
  const available = candidates.filter(item => !assigned.has(JSON.stringify([item.kind, item.sourceKey])) && matches(item));
  const collected = entries.filter(entry => (collectedKind === 'all' || entry.kind === collectedKind)
    && entry.sourceKey.toLocaleLowerCase().includes(collectedSearch.trim().toLocaleLowerCase()));
  const sourceSelection = useTransferSelection(available);
  const collectedRows = collected.map(entry => ({ ...entry, name: leafName(entry.sourceKey), preview: resolvePreview(entry) }));
  const collectedSelection = useTransferSelection(collectedRows, collectedRows.at(-1)?.id);
  const described = collected.find(entry => entry.id === collectedSelection.active) ?? collected.at(-1);
  const move = (side: Side, ids: readonly string[]) => {
    if (disabled) return;
    const moving = new Set(ids);
    if (side === 'source') {
      if (onAdd(available.filter(item => moving.has(item.id)))) sourceSelection.clear();
    } else {
      onRemove(collected.filter(entry => moving.has(entry.id)).map(entry => entry.id));
      collectedSelection.clear();
    }
  };
  const endDrag = () => { drag.current = null; setDropTarget(undefined); };
  const dropProps = (side: Side) => ({
    'data-drop-target': dropTarget === side || undefined,
    onDragOver: (event: DragEvent) => {
      if (disabled || !drag.current || drag.current.side === side) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(side);
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(undefined);
    },
    onDrop: (event: DragEvent) => {
      if (disabled || !drag.current || drag.current.side === side || event.dataTransfer.getData(TRANSFER_TYPE) !== id) return;
      event.preventDefault(); move(drag.current.side, drag.current.ids); endDrag();
    },
  });
  const startDrag = (side: Side, event: DragEvent, ids: readonly string[]) => {
    drag.current = { side, ids };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(TRANSFER_TYPE, id);
  };
  return <div className="package-transfer">
    <div className="package-transfer__panes">
      <section className="package-transfer__column" aria-labelledby={`${id}-source`} {...dropProps('source')}>
        <header className="package-transfer__heading"><h3 id={`${id}-source`}>待收录</h3>{sourceControl}</header>
        <div className="package-transfer__filters">
          <input type="search" aria-label="搜索待收录资源" placeholder="搜索动作或表情" value={search} disabled={disabled} onChange={event => setSearch(event.target.value)} />
          <FormSelect aria-label="资源类型" value={kind} disabled={disabled} options={[{ value: 'all', label: '动作与表情' }, { value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={setKind} />
          <FormSelect aria-label="动作名前缀" value={effectivePrefix} disabled={disabled} options={[{ value: '', label: '全部前缀' }, ...prefixes.map(value => ({ value, label: value }))]} onChange={setPrefix} />
        </div>
        <PerformanceTransferList rows={available} side="source" selection={sourceSelection} disabled={disabled}
          empty={candidates.length ? '没有符合筛选的待收录资源' : '模型没有声明动作或表情'}
          onMove={ids => move('source', ids)} onPreview={onPreview} onDragStart={(event, ids) => startDrag('source', event, ids)} onDragEnd={endDrag} />
      </section>
      <div className="package-transfer__arrows" role="group" aria-label="转移资源">
        <button className="btn" type="button" aria-label="收录选中资源" title="收录选中资源" disabled={disabled || !sourceSelection.selected.length}
          onClick={() => move('source', sourceSelection.selected.map(row => row.id))}><IconChevronRight width={20} height={20} aria-hidden="true" /></button>
        <button className="btn" type="button" aria-label="移出选中资源" title="移出选中资源" disabled={disabled || !collectedSelection.selected.length}
          onClick={() => move('collected', collectedSelection.selected.map(row => row.id))}><IconChevronLeft width={20} height={20} aria-hidden="true" /></button>
      </div>
      <section className="package-transfer__column package-transfer__column--selected" aria-labelledby={`${id}-selected`} {...dropProps('collected')}>
        <header className="package-transfer__heading"><h3 id={`${id}-selected`}>{roleName}的动作与表情</h3><span>{entries.filter(entry => entry.kind === 'motion').length} 个动作 · {entries.filter(entry => entry.kind === 'expression').length} 个表情</span></header>
        <div className="package-transfer__filters">
          <input type="search" aria-label="搜索已收录资源" placeholder="搜索已收录的动作或表情" value={collectedSearch} disabled={disabled} onChange={event => setCollectedSearch(event.target.value)} />
          <FormSelect aria-label="已收录资源类型" value={collectedKind} disabled={disabled} options={[{ value: 'all', label: '动作与表情' }, { value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={setCollectedKind} />
        </div>
        <PerformanceTransferList rows={collectedRows} side="collected" selection={collectedSelection} disabled={disabled} empty="尚未收录动作或表情"
          onMove={ids => move('collected', ids)} onPreview={onPreview} onDragStart={(event, ids) => startDrag('collected', event, ids)} onDragEnd={endDrag} />
        {described && <div className="package-transfer__description">
          <label htmlFor={`${id}-description`}>{described.kind === 'motion' ? '动作说明' : '表情说明'}<span title={described.sourceKey}>{described.sourceKey}</span></label>
          <textarea id={`${id}-description`} aria-label={`${described.sourceKey} 的用途说明`} rows={2} placeholder="描述动作或表情的用途" value={described.description ?? ''} disabled={disabled}
            onChange={event => onDescription(described.id, event.target.value)} />
        </div>}
      </section>
    </div>
  </div>;
}
