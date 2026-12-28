import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import type { Live2DRuntimeFamily } from '../../../services/collaboration/assets/Live2DModelEntry';
import { FormSelect } from '../../FormSelect';
import { IconPencil, IconPlay, IconPlus, IconTrash } from '../../icons';
import { useVirtualSelectOptions } from '../../hooks/useVirtualSelectOptions';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { performanceSections } from '../performanceNavigation';
import { PerformanceEntryDetail } from './PerformanceEntryDetail';
import { PUBLIC_ROLE, roleDisplayLabel, roleShortLabel } from './workbenchPackageOperations';

type SortMode = 'default' | 'name' | 'missing-first';

const nameCollator = new Intl.Collator(undefined, { numeric: true });

function countSummary(entries: readonly PerformancePackageDraftEntry[]): string {
  const motions = entries.filter(entry => entry.kind === 'motion').length;
  const expressions = entries.length - motions;
  if (motions && expressions) return `${motions} 动作 · ${expressions} 表情`;
  if (motions) return `${motions} 动作`;
  if (expressions) return `${expressions} 表情`;
  return '';
}

function parentPrefix(sourceKey: string): string {
  const slash = sourceKey.lastIndexOf('/');
  return slash < 0 ? '' : `${sourceKey.slice(0, slash)}/`;
}

export function PerformanceRoleEditor({
  entries,
  roleName,
  currentRole,
  allRolesMode = false,
  roles,
  disabled,
  modelOptions,
  previewActor,
  fallbackPreviewModel,
  initialEntryId,
  headerExtra,
  onPreviewActorChange,
  onOpenCollect,
  onRemove,
  onMoveToRole,
  onDescription,
  onBatchDescription,
  resolvePreview,
  resolveRuntimeFamily,
}: {
  entries: readonly PerformancePackageDraftEntry[];
  roleName: string;
  currentRole: string;
  allRolesMode?: boolean;
  roles: readonly PerformancePackageRole[];
  disabled: boolean;
  modelOptions: readonly { value: string; label: string; title?: string }[];
  previewActor: string;
  fallbackPreviewModel?: string;
  initialEntryId?: string;
  headerExtra?: ReactNode;
  onPreviewActorChange: (model: string) => void;
  onOpenCollect?: () => void;
  onRemove: (ids: readonly string[]) => void;
  onMoveToRole: (ids: readonly string[], targetRole: string) => boolean;
  onDescription: (id: string, description: string) => void;
  onBatchDescription: (ids: readonly string[], description: string) => void;
  resolvePreview: (entry: PerformancePackageDraftEntry) => PerformanceItem | undefined;
  resolveRuntimeFamily: (entry: PerformancePackageDraftEntry) => Live2DRuntimeFamily | undefined;
}) {
  const id = useId();
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('all');
  const [descriptionFilter, setDescriptionFilter] = useState('all');
  const [groupFilter, setGroupFilter] = useState('');
  const [sortBy, setSortBy] = useState<SortMode>('default');
  const [editingDescription, setEditingDescription] = useState<string>();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [activeChoice, setActiveChoice] = useState(initialEntryId ?? '');
  const [anchor, setAnchor] = useState(initialEntryId ?? '');

  useEffect(() => {
    if (!initialEntryId) return;
    setActiveChoice(initialEntryId);
    setAnchor(initialEntryId);
  }, [initialEntryId]);
  const [batchEditing, setBatchEditing] = useState(false);
  const [batchText, setBatchText] = useState('');
  const hasPreviewModel = Boolean(
    previewActor
    || fallbackPreviewModel
    || modelOptions.length > 0
    || entries.some(entry => Boolean(resolvePreview(entry)?.model)),
  );
  const [previewOpen, setPreviewOpen] = useState(hasPreviewModel);
  const [playbackId, setPlaybackId] = useState(0);

  const missingCount = useMemo(() => entries.filter(entry => !entry.description?.trim()).length, [entries]);
  const describedCount = entries.length - missingCount;

  // Build compact intent or directory grouping options only when entries actually form groups.
  const grouping = useMemo(() => {
    const asItems = entries.map<PerformanceItem>(entry => ({
      id: entry.id,
      key: entry.sourceKey,
      name: leafName(entry.sourceKey),
      kind: entry.kind,
      model: '',
      group: '',
      source: '',
    }));
    const sections = performanceSections(asItems);
    const compressesByIntent = sections.length >= 2 && sections.length <= Math.ceil(entries.length / 2);
    if (compressesByIntent) {
      const idMap = new Map<string, Set<string>>();
      const options = sections.map(section => {
        idMap.set(`intent:${section.id}`, new Set(section.items.map(item => item.id)));
        return { value: `intent:${section.id}`, label: `${section.label} (${section.items.length})` };
      });
      return { label: '全部意图', options, idMap };
    }
    const prefixCounts = new Map<string, Set<string>>();
    for (const entry of entries) {
      const prefix = parentPrefix(entry.sourceKey);
      if (!prefix) continue;
      const set = prefixCounts.get(prefix) ?? new Set<string>();
      set.add(entry.id);
      prefixCounts.set(prefix, set);
    }
    if (prefixCounts.size > 1) {
      const idMap = new Map<string, Set<string>>();
      const options = [...prefixCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([prefix, set]) => {
          idMap.set(`prefix:${prefix}`, set);
          return { value: `prefix:${prefix}`, label: `${prefix} (${set.size})` };
        });
      return { label: '全部目录', options, idMap };
    }
    return null;
  }, [entries]);

  const effectiveGroup = grouping && grouping.idMap.has(groupFilter) ? groupFilter : '';
  const filtered = !!search.trim() || kind !== 'all' || descriptionFilter !== 'all' || !!effectiveGroup;

  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const allowedGroupIds = effectiveGroup ? grouping?.idMap.get(effectiveGroup) : undefined;
    const matched = entries.filter(entry => entry.id === editingDescription || (
      (kind === 'all' || entry.kind === kind)
      && (descriptionFilter === 'all'
        || (descriptionFilter === 'missing' ? !entry.description?.trim() : !!entry.description?.trim()))
      && (!allowedGroupIds || allowedGroupIds.has(entry.id))
      && (!query || `${entry.sourceKey}\n${entry.owner ?? ''}\n${entry.description ?? ''}`.toLocaleLowerCase().includes(query))
    ));
    if (sortBy === 'default') return matched;
    return [...matched].sort((a, b) => {
      if (sortBy === 'missing-first') {
        const missingDelta = Number(!b.description?.trim()) - Number(!a.description?.trim());
        if (missingDelta !== 0) return missingDelta;
      }
      return nameCollator.compare(leafName(a.sourceKey), leafName(b.sourceKey));
    });
  }, [entries, editingDescription, kind, descriptionFilter, effectiveGroup, grouping, search, sortBy]);

  const activeEntry = useMemo(
    () => visible.find(entry => entry.id === activeChoice) ?? visible[0],
    [visible, activeChoice],
  );
  const activeIndex = activeEntry ? visible.findIndex(entry => entry.id === activeEntry.id) : -1;

  const selectedVisible = useMemo(() => visible.filter(entry => checked.has(entry.id)), [visible, checked]);
  const selectedIds = useMemo(() => new Set(selectedVisible.map(entry => entry.id)), [selectedVisible]);
  const allSelected = visible.length > 0 && selectedVisible.length === visible.length;

  const rowIdentity = JSON.stringify(visible.map(entry => entry.id));
  const sizes = useMemo(() => (JSON.parse(rowIdentity) as string[]).map(value => ({ id: value, description: ' ' })), [rowIdentity]);
  const resetKey = `${currentRole}|${search}|${kind}|${descriptionFilter}|${effectiveGroup}|${sortBy}`;
  const virtual = useVirtualSelectOptions(sizes, activeIndex, true, resetKey);

  const selectActive = (entryId: string, replay = false) => {
    setActiveChoice(entryId);
    setAnchor(entryId);
    if (replay) {
      setPreviewOpen(true);
      setPlaybackId(value => value + 1);
    }
  };

  const focusInlineDescription = (entryId: string) => {
    selectActive(entryId);
    requestAnimationFrame(() => {
      const container = listContainerRef.current;
      if (!container) return;
      const inputs = container.querySelectorAll<HTMLInputElement>('input[data-entry-desc]');
      for (const input of inputs) {
        if (input.dataset.entryDesc === entryId) {
          input.focus();
          input.select();
          return;
        }
      }
    });
  };

  const toggleChecked = (entryId: string, range = false) => {
    const index = visible.findIndex(entry => entry.id === entryId);
    const start = visible.findIndex(entry => entry.id === anchor);
    if (range && index >= 0 && start >= 0) {
      setChecked(new Set(visible.slice(Math.min(start, index), Math.max(start, index) + 1).map(entry => entry.id)));
    } else {
      setChecked(previous => {
        const next = new Set(previous);
        if (next.has(entryId)) next.delete(entryId);
        else next.add(entryId);
        return next;
      });
      setAnchor(entryId);
    }
    setActiveChoice(entryId);
  };

  const toggleAll = () => setChecked(new Set(allSelected ? [] : visible.map(entry => entry.id)));
  const clearFilters = () => { setSearch(''); setKind('all'); setDescriptionFilter('all'); setGroupFilter(''); };

  const removeEntries = (ids: readonly string[]) => {
    if (!ids.length) return;
    const removing = new Set(ids);
    if (activeEntry && removing.has(activeEntry.id)) {
      const next = visible.find((entry, index) => index > activeIndex && !removing.has(entry.id))
        ?? [...visible].reverse().find(entry => !removing.has(entry.id));
      setActiveChoice(next?.id ?? '');
    }
    setChecked(previous => new Set([...previous].filter(item => !removing.has(item))));
    setBatchEditing(false);
    onRemove(ids);
  };

  const moveEntries = (ids: readonly string[], targetRole: string) => {
    if (!ids.length) return;
    if (!allRolesMode && targetRole === currentRole) return;
    if (onMoveToRole(ids, targetRole)) {
      const moving = new Set(ids);
      setChecked(previous => new Set([...previous].filter(item => !moving.has(item))));
      setBatchEditing(false);
    }
  };

  const applyBatchDescription = () => {
    if (!selectedVisible.length) return;
    onBatchDescription(selectedVisible.map(entry => entry.id), batchText);
    setBatchEditing(false);
    setBatchText('');
  };

  const findNextMissingFrom = useCallback((fromIndex: number, excludeId?: string) => {
    if (!visible.length) return undefined;
    const start = fromIndex >= 0 ? fromIndex : -1;
    for (let offset = 1; offset <= visible.length; offset++) {
      const candidate = visible[(start + offset) % visible.length];
      if (candidate.id !== excludeId && !candidate.description?.trim()) return candidate;
    }
    return undefined;
  }, [visible]);

  const nextMissingEntry = useMemo(
    () => findNextMissingFrom(activeIndex, activeEntry?.id),
    [findNextMissingFrom, activeIndex, activeEntry?.id],
  );

  const moveRoleOptions = useMemo(() => {
    const named = roles
      .filter(item => item.name !== PUBLIC_ROLE && (allRolesMode || item.name !== currentRole))
      .map(item => ({ value: item.name, label: item.name }));
    if (allRolesMode || currentRole !== PUBLIC_ROLE) {
      named.push({ value: PUBLIC_ROLE, label: roleDisplayLabel(PUBLIC_ROLE) });
    }
    return named;
  }, [roles, currentRole, allRolesMode]);

  const summary = countSummary(entries);

  return (
    <div className="package-editor">
      <section className="package-editor__list-pane" aria-labelledby={`${id}-heading`}>
        <header className="package-editor__header">
          <div className="package-editor__heading">
            <h3 id={`${id}-heading`}>{roleName}</h3>
            {summary && <span className="package-editor__counts">{summary}</span>}
            {missingCount > 0 && descriptionFilter !== 'missing' && (
              <button
                className="package-editor__missing-pill"
                type="button"
                disabled={disabled}
                onClick={() => setDescriptionFilter('missing')}
              >
                {missingCount} 未写
              </button>
            )}
          </div>
          <div className="package-editor__header-actions">
            {headerExtra}
            {onOpenCollect && (
              <button className="btn" type="button" disabled={disabled} onClick={onOpenCollect}>
                <IconPlus width={14} height={14} aria-hidden="true" />
                从模型添加
              </button>
            )}
          </div>
        </header>

        <div className="package-editor__filters">
          <input
            className="package-editor__search"
            type="search"
            aria-label="搜索已收录项"
            placeholder="搜名称或说明"
            value={search}
            disabled={disabled}
            onChange={event => setSearch(event.target.value)}
          />
          <FormSelect
            aria-label="筛选已收录类型"
            value={kind}
            disabled={disabled}
            options={[
              { value: 'all', label: '全部类型' },
              { value: 'motion', label: '动作' },
              { value: 'expression', label: '表情' },
            ]}
            onChange={setKind}
          />
          <FormSelect
            aria-label="按说明筛选"
            value={descriptionFilter}
            disabled={disabled}
            options={[
              { value: 'all', label: '全部说明' },
              { value: 'missing', label: `未写说明（${missingCount}）` },
              { value: 'described', label: `已写说明（${describedCount}）` },
            ]}
            onChange={setDescriptionFilter}
          />
          {grouping && (
            <FormSelect
              aria-label="按分组筛选"
              value={effectiveGroup}
              disabled={disabled}
              options={[
                { value: '', label: grouping.label },
                ...grouping.options,
              ]}
              onChange={setGroupFilter}
            />
          )}
          <FormSelect
            aria-label="排序方式"
            value={sortBy}
            disabled={disabled}
            options={[
              { value: 'default', label: '默认顺序' },
              { value: 'name', label: '按名称' },
              { value: 'missing-first', label: '未写优先' },
            ]}
            onChange={value => setSortBy(value as SortMode)}
          />
          {filtered && (
            <div className="package-editor__filter-summary">
              <span>匹配 {visible.length} / {entries.length} 项</span>
              <button className="btn" type="button" aria-label="清空筛选" disabled={disabled} onClick={clearFilters}>
                清空筛选
              </button>
            </div>
          )}
        </div>

        {visible.length > 0 && (
          <div className="package-editor__selection-bar">
            <label>
              <input
                type="checkbox"
                aria-label="全选已收录项"
                checked={allSelected}
                ref={element => { if (element) element.indeterminate = !!selectedVisible.length && !allSelected; }}
                disabled={disabled}
                onChange={toggleAll}
              />
              全选
            </label>
            {selectedVisible.length > 0 && (
              <div className="package-editor__batch-actions">
                <span>已选 {selectedVisible.length} 项</span>
                <button
                  className="btn package-editor__batch-btn"
                  type="button"
                  disabled={disabled}
                  aria-expanded={batchEditing}
                  onClick={() => setBatchEditing(value => !value)}
                >
                  <IconPencil width={12} height={12} aria-hidden="true" />
                  批量写说明
                </button>
                {moveRoleOptions.length > 0 && (
                  <FormSelect
                    aria-label="批量移至角色"
                    value=""
                    placeholder="移至角色…"
                    disabled={disabled}
                    options={moveRoleOptions}
                    onChange={target => moveEntries(selectedVisible.map(entry => entry.id), target)}
                  />
                )}
                <button
                  className="btn package-editor__batch-remove"
                  type="button"
                  disabled={disabled}
                  onClick={() => removeEntries(selectedVisible.map(entry => entry.id))}
                >
                  <IconTrash width={13} height={13} aria-hidden="true" />
                  移除所选
                </button>
              </div>
            )}
          </div>
        )}

        {batchEditing && selectedVisible.length > 0 && (
          <form
            className="package-editor__batch-desc-bar"
            onSubmit={event => {
              event.preventDefault();
              applyBatchDescription();
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setBatchEditing(false);
              }
            }}
          >
            <input
              type="text"
              autoFocus
              aria-label="批量说明内容"
              placeholder={`为已选 ${selectedVisible.length} 项填写统一说明（如：开心微笑回应）`}
              value={batchText}
              disabled={disabled}
              onChange={event => setBatchText(event.target.value)}
            />
            <button className="btn btn--primary" type="submit" disabled={disabled}>
              应用到 {selectedVisible.length} 项
            </button>
            <button className="btn" type="button" disabled={disabled} onClick={() => setBatchEditing(false)}>
              取消
            </button>
          </form>
        )}

        <div
          ref={element => {
            listContainerRef.current = element;
            virtual.setElement(element);
          }}
          onScroll={virtual.onScroll}
          className="package-editor__list"
          role="grid"
          aria-label="已收录列表"
          aria-rowcount={visible.length}
          aria-multiselectable="true"
          tabIndex={0}
          aria-activedescendant={activeIndex >= 0 ? `${id}-row-${activeIndex}` : undefined}
          onKeyDown={event => {
            if (event.target !== event.currentTarget || disabled || event.nativeEvent.isComposing) return;
            const { key } = event;
            if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'a') {
              event.preventDefault();
              setChecked(new Set(visible.map(entry => entry.id)));
            } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key) && visible.length) {
              event.preventDefault();
              const nextIndex = key === 'Home' ? 0
                : key === 'End' ? visible.length - 1
                  : Math.max(0, Math.min(visible.length - 1, activeIndex + (key === 'ArrowDown' ? 1 : -1)));
              const target = visible[nextIndex];
              if (event.shiftKey) toggleChecked(target.id, true);
              else selectActive(target.id);
            } else if (key === ' ' && activeEntry) {
              event.preventDefault();
              toggleChecked(activeEntry.id);
            } else if (key === 'Enter' && activeEntry) {
              event.preventDefault();
              focusInlineDescription(activeEntry.id);
            } else if (key === 'Delete') {
              const ids = selectedVisible.length ? selectedVisible.map(entry => entry.id) : activeEntry ? [activeEntry.id] : [];
              if (ids.length) { event.preventDefault(); removeEntries(ids); }
            }
          }}
        >
          {!visible.length ? (
            <div className="package-editor__empty">
              <p>没有匹配的动作或表情</p>
              {filtered && (
                <button className="btn" type="button" disabled={disabled} onClick={clearFilters}>
                  清空筛选
                </button>
              )}
            </div>
          ) : (
            <div className="package-editor__rows" style={virtual.virtualized ? { height: virtual.totalHeight } : undefined}>
              {virtual.indices.map(index => {
                const entry = visible[index];
                const name = leafName(entry.sourceKey);
                const isSelected = selectedIds.has(entry.id);
                const isActive = activeEntry?.id === entry.id;
                const preview = resolvePreview(entry);
                return (
                  <div
                    id={`${id}-row-${index}`}
                    key={entry.id}
                    data-option-index={index}
                    role="row"
                    aria-rowindex={index + 1}
                    aria-selected={isSelected}
                    data-active={isActive || undefined}
                    className="package-editor__row"
                    onClick={event => {
                      if (disabled) return;
                      if (event.shiftKey || event.ctrlKey || event.metaKey) {
                        toggleChecked(entry.id, event.shiftKey);
                      } else {
                        selectActive(entry.id);
                      }
                    }}
                    style={virtual.virtualized ? { position: 'absolute', top: virtual.offsets[index], left: 0, right: 0 } : undefined}
                  >
                    <div role="gridcell" onClick={event => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`选择已收录 ${entry.sourceKey}`}
                        checked={isSelected}
                        disabled={disabled}
                        onChange={() => toggleChecked(entry.id)}
                      />
                    </div>
                    <div role="gridcell" className="package-editor__item">
                      <div className="package-editor__item-top">
                        <strong title={entry.sourceKey}>{name}</strong>
                        <span className="package-editor__kind">{entry.kind === 'motion' ? '动作' : '表情'}</span>
                        {allRolesMode && (
                          <span className="package-editor__role-tag">{roleShortLabel(entry.owner)}</span>
                        )}
                      </div>
                      <input
                        type="text"
                        className={`package-editor__inline-desc${entry.description?.trim() ? '' : ' package-editor__inline-desc--missing'}`}
                        data-entry-desc={entry.id}
                        aria-label={`${entry.sourceKey} 的说明`}
                        placeholder="写一句用途说明（Enter 跳下一项）"
                        value={entry.description ?? ''}
                        disabled={disabled}
                        onClick={event => event.stopPropagation()}
                        onFocus={() => {
                          setEditingDescription(entry.id);
                          selectActive(entry.id);
                        }}
                        onBlur={() => setEditingDescription(undefined)}
                        onChange={event => onDescription(entry.id, event.target.value)}
                        onKeyDown={event => {
                          event.stopPropagation();
                          if (event.nativeEvent.isComposing) return;
                          if (event.key === 'Enter' || (event.altKey && event.key === 'ArrowDown')) {
                            event.preventDefault();
                            const nextTarget = descriptionFilter === 'missing'
                              ? findNextMissingFrom(index, entry.id)
                              : visible[index + 1];
                            if (nextTarget) {
                              setEditingDescription(nextTarget.id);
                              focusInlineDescription(nextTarget.id);
                            } else {
                              event.currentTarget.blur();
                            }
                          } else if (event.altKey && event.key === 'ArrowUp') {
                            event.preventDefault();
                            const prevTarget = visible[index - 1];
                            if (prevTarget) {
                              setEditingDescription(prevTarget.id);
                              focusInlineDescription(prevTarget.id);
                            }
                          }
                        }}
                      />
                    </div>
                    <div role="gridcell" onClick={event => event.stopPropagation()}>
                      <button
                        className="btn btn--icon package-editor__play"
                        type="button"
                        aria-label={`预览 ${entry.sourceKey}`}
                        title="在右侧预览"
                        disabled={disabled || !preview}
                        onClick={() => selectActive(entry.id, true)}
                      >
                        <IconPlay width={14} height={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <div className="package-editor__detail-pane">
        {activeEntry ? (
          <PerformanceEntryDetail
            entry={activeEntry}
            preview={resolvePreview(activeEntry)}
            runtimeFamily={resolveRuntimeFamily(activeEntry)}
            roles={roles}
            allRolesMode={allRolesMode}
            disabled={disabled}
            modelOptions={modelOptions}
            previewActor={previewActor}
            fallbackPreviewModel={fallbackPreviewModel}
            onPreviewActorChange={onPreviewActorChange}
            previewOpen={previewOpen}
            onTogglePreview={() => setPreviewOpen(value => !value)}
            playbackId={playbackId}
            onDescription={onDescription}
            onDescriptionFocus={entryId => setEditingDescription(entryId)}
            onDescriptionBlur={() => setEditingDescription(undefined)}
            onRemove={entryId => removeEntries([entryId])}
            onMoveToRole={moveEntries}
            canPrev={activeIndex > 0}
            canNext={activeIndex >= 0 && activeIndex < visible.length - 1}
            hasNextMissing={!!nextMissingEntry}
            onPrev={() => { if (activeIndex > 0) focusInlineDescription(visible[activeIndex - 1].id); }}
            onNext={() => { if (activeIndex >= 0 && activeIndex < visible.length - 1) focusInlineDescription(visible[activeIndex + 1].id); }}
            onNextMissing={() => { if (nextMissingEntry) focusInlineDescription(nextMissingEntry.id); }}
          />
        ) : (
          <div className="package-editor__detail-empty">
            <p>当前筛选条件下没有选中的条目。</p>
          </div>
        )}
      </div>
    </div>
  );
}
