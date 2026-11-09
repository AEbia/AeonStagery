import { useEffect, useMemo, useRef, useState } from 'react';
import { IconPlay } from '../icons';
import type { PerformanceItem } from './performanceBrowserModel';
import './performanceResources.css';
import { performanceSections, performanceVariantName } from './performanceNavigation';
import { FormSelect } from '../FormSelect';

const PAGE_SIZE = 18;
interface Props {
  items: readonly PerformanceItem[];
  onSelect?: (item: PerformanceItem) => void;
  onPreview?: (item: PerformanceItem) => void;
  onDetails?: (item: PerformanceItem) => void;
  value?: string;
}
/** Bounded pages expose direct name ranges, including large vendor model catalogs. */
export function PerformanceBrowser({ items, onSelect, onPreview, onDetails, value }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [page, setPage] = useState<number | null>(null);
  const [section, setSection] = useState<string | null>(null);
  const [choosingGroup, setChoosingGroup] = useState(() => !items.some(item => item.group === '当前角色') && new Set(items.map(item => item.group)).size > 1);
  const [continuous, setContinuous] = useState(false);
  const groups = useMemo(() => [...new Set(items.map(item => item.group))], [items]);
  const activeGroup = groups.includes(group) ? group : groups[0];
  const filtered = useMemo(() => items.filter(item => search.trim()
    ? search.toLocaleLowerCase().split(/\s+/).every(word => `${item.name} ${item.key} ${item.description ?? ''} ${item.group} ${item.source}`.toLocaleLowerCase().includes(word))
    : item.group === activeGroup), [items, search, activeGroup]);
  const sections = useMemo(() => performanceSections(filtered), [filtered]);
  const selectedSection = sections.find(item => item.id === section);
  const scoped = search ? filtered : selectedSection?.items ?? filtered;
  const pageCount = Math.ceil(scoped.length / PAGE_SIZE);
  const currentPage = Math.min(page ?? 0, Math.max(0, pageCount - 1));
  const visible = scoped.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  useEffect(() => { setPage(null); setSection(null); }, [search, activeGroup]);
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of filtered) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  }, [filtered]);
  const accessibleName = (item: PerformanceItem) => duplicateNames.has(item.name) && item.key !== item.name ? `${item.name} · ${item.key}` : item.name;
  const ranges = Array.from({ length: pageCount }, (_, index) => ({ index, first: scoped[index * PAGE_SIZE].name, last: scoped[Math.min(scoped.length - 1, (index + 1) * PAGE_SIZE - 1)].name }));
  return <div className="performance-browser" ref={rootRef}>
    <input className="form-input" type="search" aria-label="搜索动作或说明" placeholder="搜索名称或说明" value={search} onChange={event => { setSearch(event.target.value); setChoosingGroup(false); }} />
    <div className="performance-browser__tools">
      {groups.length > 1 && <button type="button" className="btn" onClick={() => { setChoosingGroup(!choosingGroup); setSearch(''); }}>{choosingGroup ? '返回资源' : `${activeGroup} · 切换角色 / 来源`}</button>}
      {onPreview && <label className="performance-browser__auto"><input type="checkbox" checked={continuous} onChange={event => setContinuous(event.target.checked)} />连续预览</label>}
    </div>
    {continuous && <small>移到条目或用方向键切换，即可预览。</small>}
    {choosingGroup ? <div className="performance-browser__grid">
      {groups.map(name => <button key={name} type="button" className="btn" onClick={() => { setGroup(name); setChoosingGroup(false); setPage(null); }}>{name} ({items.filter(item => item.group === name).length})</button>)}
    </div> : !search && !selectedSection && sections.length > 1 && filtered.length > PAGE_SIZE ? <div className="performance-browser__grid">
      {sections.map(part => <button type="button" className="btn performance-browser__section" key={part.id} onClick={() => { setSection(part.id); setPage(0); }}>
        <strong>{part.label}</strong><small>{part.items.length} 个版本{part.items[0].description ? ` · ${part.items[0].description}` : ''}</small>
      </button>)}
    </div> : <>
    {selectedSection && <div className="performance-browser__tools"><button type="button" className="btn" onClick={() => { setSection(null); setPage(null); }}>返回动作分类</button><strong>{selectedSection.label}</strong></div>}
    {pageCount > 1 && <FormSelect aria-label="名称区段" value={currentPage} onChange={value => setPage(Number(value))} portalContainerRef={rootRef}
      options={ranges.map(range => ({ value: range.index, label: `${range.first} — ${range.last}` }))} />}
    <div className="performance-browser__list" role="group" aria-label="可选项" onKeyDown={event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-resource-row]'));
      const index = rows.indexOf(document.activeElement as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault(); rows[(index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus();
    }}>
      {visible.map(item => <div key={item.id} className="performance-browser__row" data-selected={item.key === value || undefined}>
        <button type="button" data-resource-row aria-label={accessibleName(item)} className="performance-browser__choose" title={item.key}
          aria-disabled={onSelect && item.browseOnly ? true : undefined}
          onMouseEnter={() => { if (continuous) onPreview?.(item); }} onFocus={() => { if (continuous) onPreview?.(item); }}
          onClick={() => { if (onSelect && !item.browseOnly) onSelect(item); else onPreview?.(item); }}>
          <strong>{selectedSection ? performanceVariantName(item.name) : item.name}</strong><small>{item.description || item.source}{duplicateNames.has(item.name) && item.key !== item.name ? ` · ${item.key}` : ''}</small>
          {item.browseOnly && item.description && <small>{item.source}</small>}
        </button>
        {onDetails && <button type="button" className="btn" aria-label={`查看 ${item.name} 的文件信息`} onClick={() => onDetails(item)}>信息</button>}
        {onPreview && <button type="button" className="btn btn--icon" aria-label={`预览 ${accessibleName(item)}`} onClick={() => onPreview(item)}><IconPlay width={14} height={14} /></button>}
      </div>)}
      {!visible.length && <p className="performance-browser__empty">{search ? '没有匹配的资源。换个名称或清空搜索。' : '此处没有动作资源。'}</p>}
    </div>
    <div className="performance-browser__paging"><span>{scoped.length} 项</span>{pageCount > 1 && <>
      <button className="btn" type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页</button>
      <span>{currentPage + 1} / {pageCount}</span><button className="btn" type="button" disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)}>下一页</button>
    </>}</div></>}
  </div>;
}
