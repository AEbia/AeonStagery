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
  const [descriptionFilter, setDescriptionFilter] = useState('all');
  const [editingDescription, setEditingDescription] = useState<string>();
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
  const matchesSearch = (item: { sourceKey: string; description?: string }, query: string) =>
    `${item.sourceKey}\n${item.description ?? ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const matches = (item: { kind: string; sourceKey: string; description?: string }) =>
    (kind === 'all' || item.kind === kind) && (!effectivePrefix || item.sourceKey.startsWith(effectivePrefix))
    && matchesSearch(item, search);
  const unassigned = candidates.filter(item => !assigned.has(JSON.stringify([item.kind, item.sourceKey])));
  const available = unassigned.filter(matches);
  const sourceFiltered = !!search || kind !== 'all' || !!effectivePrefix;
  const collectedFiltered = !!collectedSearch || collectedKind !== 'all' || descriptionFilter !== 'all';
  const missingDescriptions = entries.filter(entry => !entry.description?.trim()).length;
  const collected = entries.filter(entry => entry.id === editingDescription || (
    (collectedKind === 'all' || entry.kind === collectedKind)
    && (descriptionFilter === 'all' || !entry.description?.trim())
    && matchesSearch(entry, collectedSearch)));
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
          <input type="search" aria-label="搜索待收录资源" placeholder="搜索名称或用途说明" value={search} disabled={disabled} onChange={event => setSearch(event.target.value)} />
          <FormSelect aria-label="资源类型" value={kind} disabled={disabled} options={[{ value: 'all', label: '动作与表情' }, { value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={setKind} />
          <FormSelect aria-label="动作名前缀" value={effectivePrefix} disabled={disabled} options={[{ value: '', label: '全部前缀' }, ...prefixes.map(value => ({ value, label: value }))]} onChange={setPrefix} />
          <div className="package-transfer__filter-summary"><span>{available.length} / {unassigned.length} 项待收录</span><button className="btn" type="button" aria-label="清除待收录筛选" disabled={disabled || !sourceFiltered} onClick={() => { setSearch(''); setKind('all'); setPrefix(''); }}>清除筛选</button></div>
        </div>
        <PerformanceTransferList rows={available} side="source" selection={sourceSelection} disabled={disabled}
          empty={!candidates.length ? '模型没有声明动作或表情' : !unassigned.length ? '这个来源的资源已全部收录' : '没有符合筛选的资源，清除筛选后继续挑选'}
          onMove={ids => move('source', ids)} onPreview={onPreview} onDragStart={(event, ids) => startDrag('source', event, ids)} onDragEnd={endDrag} />
      </section>
      <div className="package-transfer__arrows" role="group" aria-label="转移资源">
        <button className="btn" type="button" aria-label="收录选中资源" title="收录选中资源" disabled={disabled || !sourceSelection.selected.length}
          onClick={() => move('source', sourceSelection.selected.map(row => row.id))}><IconChevronRight width={20} height={20} aria-hidden="true" />{!!sourceSelection.selected.length && <span className="package-transfer__move-count" aria-hidden="true">{sourceSelection.selected.length}</span>}</button>
        <button className="btn" type="button" aria-label="移出选中资源" title="移出选中资源" disabled={disabled || !collectedSelection.selected.length}
          onClick={() => move('collected', collectedSelection.selected.map(row => row.id))}><IconChevronLeft width={20} height={20} aria-hidden="true" />{!!collectedSelection.selected.length && <span className="package-transfer__move-count" aria-hidden="true">{collectedSelection.selected.length}</span>}</button>
      </div>
      <section className="package-transfer__column package-transfer__column--selected" aria-labelledby={`${id}-selected`} {...dropProps('collected')}>
        <header className="package-transfer__heading"><h3 id={`${id}-selected`}>{roleName}的动作与表情</h3><span>{entries.filter(entry => entry.kind === 'motion').length} 个动作 · {entries.filter(entry => entry.kind === 'expression').length} 个表情</span></header>
        <div className="package-transfer__filters">
          <input type="search" aria-label="搜索已收录资源" placeholder="搜索名称或用途说明" value={collectedSearch} disabled={disabled} onChange={event => setCollectedSearch(event.target.value)} />
          <FormSelect aria-label="已收录资源类型" value={collectedKind} disabled={disabled} options={[{ value: 'all', label: '动作与表情' }, { value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={setCollectedKind} />
          <FormSelect aria-label="用途说明筛选" value={descriptionFilter} disabled={disabled} options={[{ value: 'all', label: '全部说明状态' }, { value: 'missing', label: `未填写说明（${missingDescriptions}）` }]} onChange={setDescriptionFilter} />
          <div className="package-transfer__filter-summary"><span>{collected.length} / {entries.length} 项已收录</span><button className="btn" type="button" aria-label="清除已收录筛选" disabled={disabled || !collectedFiltered} onClick={() => { setCollectedSearch(''); setCollectedKind('all'); setDescriptionFilter('all'); }}>清除筛选</button></div>
        </div>
        <PerformanceTransferList rows={collectedRows} side="collected" selection={collectedSelection} disabled={disabled} empty={entries.length ? '没有符合筛选的资源，清除筛选后查看全部' : '从左侧收录动作和表情，也可以直接拖入这里'}
          onMove={ids => move('collected', ids)} onPreview={onPreview} onDragStart={(event, ids) => startDrag('collected', event, ids)} onDragEnd={endDrag} />
        {described && <div className="package-transfer__description">
          <label htmlFor={`${id}-description`}>{described.kind === 'motion' ? '动作说明' : '表情说明'}<span title={described.sourceKey}>{described.sourceKey}</span></label>
          <textarea id={`${id}-description`} aria-label={`${described.sourceKey} 的用途说明`} rows={2} placeholder="描述动作或表情的用途" value={described.description ?? ''} disabled={disabled}
            onFocus={() => setEditingDescription(described.id)} onBlur={() => setEditingDescription(undefined)}
            onChange={event => onDescription(described.id, event.target.value)} />
        </div>}
      </section>
    </div>
  </div>;
}
