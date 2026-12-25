import { useEffect, useMemo, useRef, useState } from 'react';
import { IconCheck, IconChevronDown, IconChevronLeft, IconInfo, IconPlay, IconSearch, IconX } from '../icons';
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
  disabled?: boolean;
}
/** Bounded pages expose direct name ranges, including large vendor model catalogs. */
export function PerformanceBrowser({ items, onSelect, onPreview, onDetails, value, disabled = false }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [page, setPage] = useState<number | null>(null);
  const [section, setSection] = useState<string | null>(null);
  const [choosingGroup, setChoosingGroup] = useState(() => !items.some(item => item.group === '当前角色') && new Set(items.map(item => item.group)).size > 1);
  const [autoPreview, setAutoPreview] = useState(true);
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

  return (
    <div className="performance-browser" ref={rootRef}>
      <div className="performance-browser__controls">
        <div className="performance-browser__search">
          <IconSearch className="performance-browser__search-icon" width={14} height={14} aria-hidden="true" />
          <input
            className="performance-browser__search-input"
            type="search"
            aria-label="搜索动作或说明"
            placeholder="搜索名称或说明…"
            value={search}
            onChange={event => { setSearch(event.target.value); setChoosingGroup(false); }}
          />
          {search && (
            <button
              type="button"
              className="btn btn--icon performance-browser__search-clear"
              aria-label="清空搜索"
              onClick={() => setSearch('')}
            >
              <IconX width={12} height={12} aria-hidden="true" />
            </button>
          )}
        </div>
        {(groups.length > 1 || onPreview) && (
          <div className="performance-browser__tools">
            {groups.length > 1 && (
              <button
                type="button"
                className="performance-browser__group-trigger"
                data-active={choosingGroup || undefined}
                aria-label={choosingGroup ? '返回资源' : `${activeGroup} · 切换角色 / 来源`}
                title={choosingGroup ? '返回资源列表' : '切换角色或来源'}
                onClick={() => { setChoosingGroup(!choosingGroup); setSearch(''); }}
              >
                {choosingGroup ? (
                  <>
                    <IconChevronLeft width={13} height={13} aria-hidden="true" />
                    <span>返回列表</span>
                  </>
                ) : (
                  <>
                    <span className="performance-browser__group-label">{activeGroup}</span>
                    <IconChevronDown className="performance-browser__group-chevron" width={12} height={12} aria-hidden="true" />
                  </>
                )}
              </button>
            )}
            {onPreview && (
              <label
                className="performance-browser__auto"
                title="开启后，悬停或方向键切换条目时自动预览"
              >
                <input type="checkbox" checked={autoPreview} onChange={event => setAutoPreview(event.target.checked)} />
                <span>自动预览</span>
              </label>
            )}
          </div>
        )}
      </div>

      {choosingGroup ? (
        <div className="performance-browser__scroll custom-scrollbar">
          <div className="performance-browser__grid">
            {groups.map(name => {
              const count = items.filter(item => item.group === name).length;
              return (
                <button
                  key={name}
                  type="button"
                  className="performance-browser__tile"
                  aria-label={`${name} (${count})`}
                  data-active={name === activeGroup || undefined}
                  onClick={() => { setGroup(name); setChoosingGroup(false); setPage(null); }}
                >
                  <span className="performance-browser__tile-title">{name}</span>
                  <span className="performance-browser__tile-count" aria-hidden="true">{count}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : !search && !selectedSection && sections.length > 1 && filtered.length > PAGE_SIZE ? (
        <div className="performance-browser__scroll custom-scrollbar">
          <div className="performance-browser__grid">
            {sections.map(part => (
              <button
                type="button"
                className="performance-browser__tile performance-browser__section"
                key={part.id}
                onClick={() => { setSection(part.id); setPage(0); }}
              >
                <span className="performance-browser__section-head">
                  <strong className="performance-browser__tile-title">{part.label}</strong>
                  <span className="performance-browser__tile-count">{part.items.length}</span>
                </span>
                {part.items[0].description && (
                  <small className="performance-browser__section-desc">{part.items[0].description}</small>
                )}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          {selectedSection && (
            <div className="performance-browser__subbar">
              <button
                type="button"
                className="performance-browser__back"
                onClick={() => { setSection(null); setPage(null); }}
              >
                <IconChevronLeft width={13} height={13} aria-hidden="true" />
                <span>返回动作分类</span>
              </button>
              <strong className="performance-browser__subbar-title">{selectedSection.label}</strong>
            </div>
          )}
          {pageCount > 1 && (
            <div className="performance-browser__range-bar">
              <FormSelect
                aria-label="名称区段"
                className="performance-browser__range-select"
                value={currentPage}
                onChange={value => setPage(Number(value))}
                portalContainerRef={rootRef}
                options={ranges.map(range => ({ value: range.index, label: `${range.first} — ${range.last}` }))}
              />
            </div>
          )}
          <div
            className="performance-browser__list custom-scrollbar"
            role="group"
            aria-label="可选项"
            onKeyDown={event => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-resource-row]'));
              const index = rows.indexOf(document.activeElement as HTMLButtonElement);
              if (index < 0) return;
              event.preventDefault();
              rows[(index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus();
            }}
          >
            {visible.map(item => {
              const selected = item.key === value;
              const duplicateKey = duplicateNames.has(item.name) && item.key !== item.name;
              const subtitleParts: string[] = [];
              if (item.description) subtitleParts.push(item.description);
              else if (item.source) subtitleParts.push(item.source);
              if (duplicateKey) subtitleParts.push(item.key);
              if (item.browseOnly && item.description) subtitleParts.push(item.source);
              const subtitle = subtitleParts.join(' · ');

              return (
                <div
                  key={item.id}
                  className="performance-browser__row"
                  data-selected={selected || undefined}
                  data-browse-only={item.browseOnly || undefined}
                >
                  <button
                    type="button"
                    data-resource-row
                    disabled={disabled}
                    aria-label={accessibleName(item)}
                    className="performance-browser__choose"
                    title={item.key}
                    aria-disabled={onSelect && item.browseOnly ? true : undefined}
                    onMouseEnter={() => { if (autoPreview && !disabled) onPreview?.(item); }}
                    onFocus={() => { if (autoPreview && !disabled) onPreview?.(item); }}
                    onClick={() => { if (disabled) return; if (onSelect && !item.browseOnly) onSelect(item); else onPreview?.(item); }}
                  >
                    <span className="performance-browser__name-line">
                      <strong className="performance-browser__name">
                        {selectedSection ? performanceVariantName(item.name) : item.name}
                      </strong>
                      {selected && <IconCheck className="performance-browser__check" width={13} height={13} aria-hidden="true" />}
                    </span>
                    {subtitle && <small className="performance-browser__meta">{subtitle}</small>}
                  </button>
                  {(onDetails || onPreview) && (
                    <div className="performance-browser__row-actions">
                      {onDetails && (
                        <button
                          type="button"
                          className="btn btn--icon performance-browser__row-action"
                          aria-label={`查看 ${item.name} 的文件信息`}
                          title="文件信息"
                          onClick={() => onDetails(item)}
                        >
                          <IconInfo width={13} height={13} aria-hidden="true" />
                        </button>
                      )}
                      {onPreview && (
                        <button
                          type="button"
                          className="btn btn--icon performance-browser__row-action performance-browser__row-action--preview"
                          aria-label={`预览 ${accessibleName(item)}`}
                          title="预览"
                          onClick={() => onPreview(item)}
                        >
                          <IconPlay width={12} height={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {!visible.length && (
              <p className="performance-browser__empty">
                {search ? '没有匹配的资源，换个关键词试试' : '暂无可用资源'}
              </p>
            )}
          </div>
          <div className="performance-browser__paging">
            <span className="performance-browser__total">{scoped.length} 项</span>
            {pageCount > 1 && (
              <div className="performance-browser__pager">
                <button
                  className="btn btn--sm performance-browser__page-btn"
                  type="button"
                  disabled={currentPage === 0}
                  onClick={() => setPage(currentPage - 1)}
                >
                  上一页
                </button>
                <span className="performance-browser__page-index">{currentPage + 1} / {pageCount}</span>
                <button
                  className="btn btn--sm performance-browser__page-btn"
                  type="button"
                  disabled={currentPage + 1 === pageCount}
                  onClick={() => setPage(currentPage + 1)}
                >
                  下一页
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
