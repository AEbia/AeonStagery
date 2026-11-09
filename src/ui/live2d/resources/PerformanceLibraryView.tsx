import { useEffect, useMemo, useRef, useState } from 'react';
import { packagePerformanceItems, type PerformanceItem } from '../performanceBrowserModel';
import { PerformanceResourceList } from './PerformanceResourceList';
import { PerformanceResourceDetail } from './PerformanceResourceDetail';
import { PerformancePackagesView } from './PerformancePackagesView';
import { PerformanceCollectionForm } from './PerformanceCollectionForm';
import { PerformanceRoleAssignmentForm } from './PerformanceRoleAssignmentForm';
import { usePerformanceDescriptionEditing } from './usePerformanceDescriptionEditing';
import type { PerformanceResourceData } from './usePerformanceResourceData';
import { SettingsSegmentedControl } from '../../settings/SettingsControls';
import { FormSelect } from '../../FormSelect';
import { IconRefresh } from '../../icons';

type Tool = 'packages' | null;
export function PerformanceLibraryView({ data, busy, active, run, notify, onDirtyChange }: {
  data: PerformanceResourceData; busy: boolean; active: boolean; run: (action: () => Promise<unknown>, message?: string) => Promise<void>;
  notify: (error: string) => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const [sourceChoice, setSourceChoice] = useState('');
  const [kind, setKind] = useState<'motion' | 'expression'>('motion');
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [unwritten, setUnwritten] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [retained, setRetained] = useState<PerformanceItem | null>(null);
  const [playbackId, setPlaybackId] = useState(0);
  const [tool, setTool] = useState<Tool>(null);
  const [collecting, setCollecting] = useState<readonly PerformanceItem[] | null>(null);
  const [assigning, setAssigning] = useState<readonly PerformanceItem[] | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [collectionReport, setCollectionReport] = useState('');
  const editing = usePerformanceDescriptionEditing(data, onDirtyChange);
  const sources = useMemo(() => {
    const manifests = data.session?.manifests ?? [];
    const entries = [
      ...manifests.map(item => ({ value: `package:${item.template.id}`, label: `动作包 · ${item.template.name}`,
        path: data.session?.state.packages.find(adopted => adopted.id === item.template.id)?.manifest ?? item.template.id })),
      ...data.modelOptions.map(item => ({ value: `model:${item.value}`, label: `${/^(?:\/|[A-Za-z]:|[a-z]+:\/\/)/i.test(item.value) ? '模型文件' : '项目模型'} · ${item.label}`, path: item.value })),
    ];
    const counts = new Map<string, number>();
    for (const item of entries) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
    return entries.map(item => ({ value: item.value, label: counts.get(item.label)! > 1 ? `${item.label}（${item.path}）` : item.label }));
  }, [data.session, data.modelOptions]);
  const source = sources.some(item => item.value === sourceChoice) ? sourceChoice : sources[0]?.value ?? '';
  const packageId = source.startsWith('package:') ? source.slice(8) : '';
  const sourceModel = source.startsWith('model:') ? source.slice(6) : '';
  useEffect(() => { if (sourceModel && sourceModel !== data.model) data.setModel(sourceModel); }, [sourceModel, data.model, data.setModel]);
  const items = useMemo(() => packageId ? packagePerformanceItems(data.session, packageId, data.model)
    : data.items.filter(item => !item.namespace && !item.browseOnly), [packageId, data.session, data.items, data.model]);
  const groups = useMemo(() => [...new Set(items.filter(item => item.kind === kind).map(item => item.group))], [items, kind]);
  const matching = useMemo(() => items.filter(item => (!group || item.group === group) && (!unwritten || !item.description?.trim())
    && `${item.name} ${item.description ?? ''}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())), [items, group, unwritten, search]);
  const filtered = useMemo(() => matching.filter(item => item.kind === kind), [matching, kind]);
  const hasFilters = !!(search.trim() || group || unwritten);
  const resetFilters = () => { setSearch(''); setGroup(''); setUnwritten(false); };
  const kindCount = items.filter(item => item.kind === kind).length;
  const selectedIndex = filtered.findIndex(item => item.id === selectedId);
  const previousItem = selectedIndex > 0 ? filtered[selectedIndex - 1] : undefined;
  const nextItem = filtered[selectedIndex + 1];
  const selected = items.find(item => item.id === selectedId && item.kind === kind) ?? (data.loading ? retained : null);
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const saveRef = useRef(editing.save); saveRef.current = editing.save;
  const flushRef = useRef(editing.flush); flushRef.current = editing.flush;
  const choose = (item: PerformanceItem) => {
    if (selectedRef.current && selectedRef.current.id !== item.id) void editing.save(selectedRef.current);
    setTool(null); setCollecting(null); setAssigning(null); setSelectedId(item.id); setRetained(item); setPlaybackId(value => value + 1);
  };
  useEffect(() => {
    flushRef.current(); setSelectedId(''); setRetained(null); setSearch(''); setGroup(''); setUnwritten(false); setCollecting(null); setAssigning(null); setSelecting(false); setChecked(new Set());
  }, [source]);
  useEffect(() => { if ((!active || tool) && selectedRef.current) void saveRef.current(selectedRef.current); }, [active, tool]);
  const read = data.snapshot?.reads.find(read => read.model === sourceModel);
  const readError = !packageId && (data.error || (read?.status === 'failed' ? '无法读取模型动作，请检查模型路径后重试。' : ''));
  const collectable = matching.filter(item => !item.browseOnly);
  const collect = (entries: readonly PerformanceItem[]) => {
    setTool(null); setCollectionReport('');
    setCollecting(entries.map(item => ({ ...item, description: editing.get(item).text.trim() || item.inheritedDescription?.text })));
  };
  const toggleTool = (value: Exclude<Tool, null>) => { setCollecting(null); setAssigning(null); setTool(previous => previous === value ? null : value); };
  const checkedItems = items.filter(item => checked.has(item.id));
  const assign = async (entries: readonly PerformanceItem[]) => {
    if (selectedRef.current && editing.canEdit(selectedRef.current) && !await editing.save(selectedRef.current)) return;
    setTool(null); setCollecting(null); setAssigning(entries);
  };
  return <div className="performance-library">
    <div className="performance-resources__header">
      <label className="performance-resources__source">浏览来源<FormSelect aria-label="浏览来源" value={source} options={sources} placeholder="选择动作包或项目模型" disabled={busy} onChange={setSourceChoice} /></label>
      <div className="performance-resources__toolbar">
        <button type="button" className="btn" aria-expanded={tool === 'packages'} onClick={() => toggleTool('packages')}>管理动作包</button>
        <button type="button" className="btn btn--icon" aria-label="刷新资源" disabled={busy || data.loading} onClick={() => void run(async () => { await data.templates?.refresh(); await data.packages?.refreshInstalledPackages(); })}><IconRefresh width={14} height={14} /></button>
      </div>
    </div>
    {collectionReport && <p className="performance-library__hint" role="status">{collectionReport}</p>}
    <div className="performance-library__workspace">
      <div className="performance-library__browse">
        <div className="performance-library__filters">
          <SettingsSegmentedControl ariaLabel="资源类型" value={kind} options={[{ value: 'motion', label: '动作' }, { value: 'expression', label: '表情' }]} onChange={value => { if (selected) void editing.save(selected); setKind(value); setGroup(''); setChecked(new Set()); setSelectedId(''); setRetained(null); }} />
          <input type="search" className="settings-dialog__input" aria-label="搜索名称或说明" placeholder="搜索名称或说明" value={search} onChange={event => setSearch(event.target.value)} />
          {groups.length > 1 && <FormSelect aria-label="角色分组" value={group} options={[{ value: '', label: '全部角色' }, ...groups.map(value => ({ value, label: value }))]} onChange={setGroup} />}
        </div>
        <div className="performance-library__results">
          <span role="status">{data.loading ? '正在读取…' : hasFilters ? `${filtered.length} / ${kindCount} 项` : `共 ${kindCount} 项`}</span>
          <label className="performance-library__checkbox"><input type="checkbox" checked={unwritten} onChange={event => setUnwritten(event.target.checked)} /><span>只看未写说明</span></label>
          {hasFilters && <button type="button" className="btn" onClick={resetFilters}>清除筛选</button>}
        </div>
        {readError ? <div className="performance-library__empty" role="alert"><p>{readError}</p><button className="btn" type="button" onClick={data.refresh}>重试</button></div>
          : source ? <PerformanceResourceList items={filtered} selected={selected?.id} onSelect={choose} loading={data.loading || !!sourceModel && sourceModel !== data.model}
            emptyMessage={hasFilters ? '没有匹配的资源。清除筛选或尝试其他关键词。' : `此来源还没有${kind === 'motion' ? '动作' : '表情'}。切换资源类型或浏览来源。`}
            checked={checked} onToggle={packageId && selecting && !busy ? item => setChecked(previous => {
              const next = new Set(previous); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next;
            }) : undefined} />
            : <div className="performance-library__empty"><p>还没有动作包或项目模型。</p><button type="button" className="btn" onClick={() => setTool('packages')}>添加动作包</button></div>}
        {!packageId && source && <div className="performance-resources__browse-footer"><button className="btn" type="button" title="同时收录符合当前筛选条件的动作和表情" disabled={!data.project || busy || data.loading || !collectable.length} onClick={() => collect(collectable)}>收录为动作包（{collectable.length}）…</button></div>}
        {packageId && <div className="performance-resources__browse-footer performance-resources__toolbar">
          <button className="btn" type="button" disabled={!data.project || busy || data.loading} onClick={() => { setSelecting(value => !value); setChecked(new Set()); }}>{selecting ? '取消多选' : '选择多个动作'}</button>
          {selecting && <button className="btn" type="button" disabled={busy || data.loading || !filtered.length} onClick={() => setChecked(previous => {
            const next = new Set(previous);
            const allSelected = filtered.every(item => previous.has(item.id));
            for (const item of filtered) { if (allSelected) next.delete(item.id); else next.add(item.id); }
            return next;
          })}>{filtered.length > 0 && filtered.every(item => checked.has(item.id)) ? '取消选择当前列表' : '全选当前列表'}</button>}
          {selecting && <button className="btn" type="button" disabled={busy || data.loading || !checkedItems.length} onClick={() => void assign(checkedItems)}>分配所选（{checkedItems.length}）…</button>}
        </div>}
      </div>
      {tool || collecting || assigning ? <aside className="performance-library__detail" aria-label={assigning ? '分配角色' : collecting ? '收录动作' : '动作包管理'}>
        <div className="performance-resources__detail-heading"><h3>{assigning ? '分配角色' : collecting ? '收录动作' : '动作包管理'}</h3><button className="btn" type="button" disabled={busy} onClick={() => { setTool(null); setCollecting(null); setAssigning(null); }}>返回详情</button></div>
        {assigning ? <PerformanceRoleAssignmentForm key={assigning.map(item => item.id).join('|')} data={data} items={assigning} busy={busy} run={run}
          onCancel={() => setAssigning(null)} onAssigned={() => { setAssigning(null); setChecked(new Set()); setSelecting(false); setGroup(''); }} />
          : collecting ? <PerformanceCollectionForm data={data} items={collecting} busy={busy} run={run} onCancel={() => setCollecting(null)} onCollected={(id, skipped) => {
          setCollecting(null); setSourceChoice(`package:${id}`);
          if (skipped) setCollectionReport(`已收录可读取的资源，跳过 ${skipped} 个缺失或损坏的文件。请检查原模型的文件路径。`);
        }} />
          : <PerformancePackagesView data={data} busy={busy} run={run} />}
      </aside> : selected ? <PerformanceResourceDetail item={selected} data={data} editing={editing} playbackId={playbackId} active={active} notify={notify}
        busy={busy} onCollect={!packageId && !selected.browseOnly ? () => collect([selected]) : undefined}
        onAssign={packageId ? () => void assign([selected]) : undefined}
        position={selectedIndex >= 0 ? `${selectedIndex + 1} / ${filtered.length}` : '当前资源不在筛选结果中'}
        onPrevious={previousItem ? () => choose(previousItem) : undefined}
        onNext={nextItem ? () => choose(nextItem) : undefined} />
        : <div className="performance-library__detail performance-library__empty"><p>{packageId ? '选择包内动作，预览并填写说明。' : '选择模型动作，预览、填写说明或收录到动作库。'}</p></div>}
    </div>
  </div>;
}
