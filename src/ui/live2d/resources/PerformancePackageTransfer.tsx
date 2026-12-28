import { useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import { FormSelect } from '../../FormSelect';
import { IconChevronLeft, IconChevronRight } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import type { PackageResourceCandidate } from '../performancePackageSelection';
import { PerformanceTransferList, useTransferSelection } from './PerformanceTransferList';

const TRANSFER_TYPE = 'application/x-aeon-performance-transfer';
type Side = 'source' | 'collected';

function collectedCountLabel(entries: readonly PerformancePackageDraftEntry[]): string {
  const motions = entries.filter(entry => entry.kind === 'motion').length;
  const expressions = entries.length - motions;
  if (motions && expressions) return `${motions} 个动作 · ${expressions} 个表情`;
  if (motions) return `${motions} 个动作`;
  if (expressions) return `${expressions} 个表情`;
  return '尚未添加';
}

export function PerformancePackageTransfer({
  candidates,
  entries,
  roleName,
  otherOwners,
  sourceControl,
  disabled,
  onAdd,
  onRemove,
  onPreview,
  resolvePreview,
}: {
  candidates: readonly PackageResourceCandidate[];
  entries: readonly PerformancePackageDraftEntry[];
  roleName: string;
  otherOwners?: ReadonlyMap<string, readonly string[]>;
  sourceControl: ReactNode;
  disabled: boolean;
  onAdd: (items: readonly PackageResourceCandidate[]) => boolean;
  onRemove: (ids: readonly string[]) => void;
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
  const matchesSearch = (item: { sourceKey: string; description?: string }, query: string) =>
    `${item.sourceKey}\n${item.description ?? ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const matches = (item: { kind: string; sourceKey: string; description?: string }) =>
    (kind === 'all' || item.kind === kind) && (!effectivePrefix || item.sourceKey.startsWith(effectivePrefix))
    && matchesSearch(item, search);
  const unassigned = candidates.filter(item => !assigned.has(JSON.stringify([item.kind, item.sourceKey])));
  const available = unassigned.filter(matches);
  const sourceRows = useMemo(() => available.map(item => {
    const owners = otherOwners?.get(JSON.stringify([item.kind, item.sourceKey]));
    if (!owners?.length) return item;
    const assignedTo = owners.length === 1 ? owners[0] : `${owners[0]} 等 ${owners.length} 个角色`;
    return { ...item, assignedTo };
  }), [available, otherOwners]);
  const sourceFiltered = !!search.trim() || kind !== 'all' || !!effectivePrefix;
  const collectedFiltered = !!collectedSearch.trim() || collectedKind !== 'all';
  const collected = entries.filter(entry => (collectedKind === 'all' || entry.kind === collectedKind) && matchesSearch(entry, collectedSearch));
  const sourceSelection = useTransferSelection(sourceRows);
  const collectedRows = collected.map(entry => ({ ...entry, name: leafName(entry.sourceKey), preview: resolvePreview(entry) }));
  const collectedSelection = useTransferSelection(collectedRows, collectedRows.at(-1)?.id);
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
  return (
    <div className="package-transfer">
      <div className="package-transfer__panes">
        <section className="package-transfer__column" aria-labelledby={`${id}-source`} {...dropProps('source')}>
          <header className="package-transfer__heading">
            <h3 id={`${id}-source`}>待添加</h3>
            {unassigned.length > 0 && <span>{unassigned.length} 项可选</span>}
            {sourceControl}
          </header>
          <div className="package-transfer__filters">
            <input type="search" aria-label="搜索待添加项" placeholder="搜名称或说明" value={search} disabled={disabled} onChange={event => setSearch(event.target.value)} />
            <FormSelect aria-label="筛选类型" value={kind} disabled={disabled} options={[{ value: 'all', label: '全部类型' }, { value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={setKind} />
            {prefixes.length > 0 && (
              <FormSelect aria-label="按目录筛选" value={effectivePrefix} disabled={disabled} options={[{ value: '', label: '全部目录' }, ...prefixes.map(value => ({ value, label: value }))]} onChange={setPrefix} />
            )}
            {sourceFiltered && (
              <div className="package-transfer__filter-summary">
                <span>显示 {available.length} / {unassigned.length} 项</span>
                <button className="btn" type="button" aria-label="清空左侧筛选" disabled={disabled} onClick={() => { setSearch(''); setKind('all'); setPrefix(''); }}>清空筛选</button>
              </div>
            )}
          </div>
          <PerformanceTransferList
            rows={sourceRows}
            side="source"
            selection={sourceSelection}
            disabled={disabled}
            resetKey={`source|${kind}|${effectivePrefix}|${search}`}
            empty={!candidates.length ? '这个来源里没有可用的动作或表情' : !unassigned.length ? '这里的动作和表情已经全部添加' : '没有匹配项，清空筛选后再看'}
            onMove={ids => move('source', ids)}
            onPreview={onPreview}
            onDragStart={(event, ids) => startDrag('source', event, ids)}
            onDragEnd={endDrag}
          />
        </section>
        <div className="package-transfer__arrows" role="group" aria-label="添加或移除">
          <button
            className="btn"
            type="button"
            aria-label="添加到角色"
            title="添加到当前角色"
            disabled={disabled || !sourceSelection.selected.length}
            onClick={() => move('source', sourceSelection.selected.map(row => row.id))}
          >
            <IconChevronRight width={20} height={20} aria-hidden="true" />
            {!!sourceSelection.selected.length && <span className="package-transfer__move-count" aria-hidden="true">{sourceSelection.selected.length}</span>}
          </button>
          <button
            className="btn"
            type="button"
            aria-label="从角色移除"
            title="从当前角色移除"
            disabled={disabled || !collectedSelection.selected.length}
            onClick={() => move('collected', collectedSelection.selected.map(row => row.id))}
          >
            <IconChevronLeft width={20} height={20} aria-hidden="true" />
            {!!collectedSelection.selected.length && <span className="package-transfer__move-count" aria-hidden="true">{collectedSelection.selected.length}</span>}
          </button>
        </div>
        <section className="package-transfer__column package-transfer__column--selected" aria-labelledby={`${id}-selected`} {...dropProps('collected')}>
          <header className="package-transfer__heading">
            <h3 id={`${id}-selected`}>{roleName}已收录</h3>
            <span>{collectedCountLabel(entries)}</span>
          </header>
          {entries.length > 0 && (
            <div className="package-transfer__filters package-transfer__filters--compact">
              <input type="search" aria-label="搜索已添加项" placeholder="搜名称或说明" value={collectedSearch} disabled={disabled} onChange={event => setCollectedSearch(event.target.value)} />
              <FormSelect aria-label="筛选已添加类型" value={collectedKind} disabled={disabled} options={[{ value: 'all', label: '全部类型' }, { value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={setCollectedKind} />
              {collectedFiltered && (
                <div className="package-transfer__filter-summary">
                  <span>显示 {collected.length} / {entries.length} 项</span>
                  <button className="btn" type="button" aria-label="清空右侧筛选" disabled={disabled} onClick={() => { setCollectedSearch(''); setCollectedKind('all'); }}>清空筛选</button>
                </div>
              )}
            </div>
          )}
          <PerformanceTransferList
            rows={collectedRows}
            side="collected"
            selection={collectedSelection}
            disabled={disabled}
            resetKey={`collected|${collectedKind}|${collectedSearch}`}
            empty={entries.length ? '没有匹配项，清空筛选后查看全部' : '从左侧勾选或直接拖入动作与表情'}
            onMove={ids => move('collected', ids)}
            onPreview={onPreview}
            onDragStart={(event, ids) => startDrag('collected', event, ids)}
            onDragEnd={endDrag}
          />
        </section>
      </div>
    </div>
  );
}
