import { useId, useMemo, useState } from 'react';
import type { PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import { FormSelect } from '../../FormSelect';
import { IconPlay, IconPlus, IconTrash } from '../../icons';
import { useVirtualSelectOptions } from '../../hooks/useVirtualSelectOptions';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { PerformanceEntryDetail } from './PerformanceEntryDetail';

function countSummary(entries: readonly PerformancePackageDraftEntry[]): string {
  const motions = entries.filter(entry => entry.kind === 'motion').length;
  const expressions = entries.length - motions;
  if (motions && expressions) return `${motions} 个动作 · ${expressions} 个表情`;
  if (motions) return `${motions} 个动作`;
  if (expressions) return `${expressions} 个表情`;
  return '';
}

export function PerformanceRoleEditor({
  entries,
  roleName,
  currentRole,
  roles,
  disabled,
  modelOptions,
  previewActor,
  onPreviewActorChange,
  onOpenCollect,
  onRemove,
  onMoveToRole,
  onDescription,
  resolvePreview,
}: {
  entries: readonly PerformancePackageDraftEntry[];
  roleName: string;
  currentRole: string;
  roles: readonly PerformancePackageRole[];
  disabled: boolean;
  modelOptions: readonly { value: string; label: string }[];
  previewActor: string;
  onPreviewActorChange: (model: string) => void;
  onOpenCollect: () => void;
  onRemove: (ids: readonly string[]) => void;
  onMoveToRole: (ids: readonly string[], targetRole: string) => boolean;
  onDescription: (id: string, description: string) => void;
  resolvePreview: (entry: PerformancePackageDraftEntry) => PerformanceItem | undefined;
}) {
  const id = useId();
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('all');
  const [descriptionFilter, setDescriptionFilter] = useState('all');
  const [editingDescription, setEditingDescription] = useState<string>();
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [activeChoice, setActiveChoice] = useState('');
  const [anchor, setAnchor] = useState('');
  const [previewOpen, setPreviewOpen] = useState(true);
  const [playbackId, setPlaybackId] = useState(0);

  const missingCount = useMemo(() => entries.filter(entry => !entry.description?.trim()).length, [entries]);
  const describedCount = entries.length - missingCount;
  const filtered = !!search.trim() || kind !== 'all' || descriptionFilter !== 'all';

  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return entries.filter(entry => entry.id === editingDescription || (
      (kind === 'all' || entry.kind === kind)
      && (descriptionFilter === 'all'
        || (descriptionFilter === 'missing' ? !entry.description?.trim() : !!entry.description?.trim()))
      && (!query || `${entry.sourceKey}\n${entry.description ?? ''}`.toLocaleLowerCase().includes(query))
    ));
  }, [entries, editingDescription, kind, descriptionFilter, search]);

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
  const virtual = useVirtualSelectOptions(sizes, activeIndex, true);

  const selectActive = (entryId: string, replay = false) => {
    setActiveChoice(entryId);
    setAnchor(entryId);
    if (replay) {
      setPreviewOpen(true);
      setPlaybackId(value => value + 1);
    }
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
  const clearFilters = () => { setSearch(''); setKind('all'); setDescriptionFilter('all'); };

  const removeEntries = (ids: readonly string[]) => {
    if (!ids.length) return;
    const removing = new Set(ids);
    if (activeEntry && removing.has(activeEntry.id)) {
      const next = visible.find((entry, index) => index > activeIndex && !removing.has(entry.id))
        ?? [...visible].reverse().find(entry => !removing.has(entry.id));
      setActiveChoice(next?.id ?? '');
    }
    setChecked(previous => new Set([...previous].filter(item => !removing.has(item))));
    onRemove(ids);
  };

  const moveEntries = (ids: readonly string[], targetRole: string) => {
    if (!ids.length || targetRole === currentRole) return;
    if (onMoveToRole(ids, targetRole)) {
      const moving = new Set(ids);
      setChecked(previous => new Set([...previous].filter(item => !moving.has(item))));
    }
  };

  const nextMissingEntry = useMemo(() => {
    if (!visible.length) return undefined;
    const start = activeIndex >= 0 ? activeIndex : -1;
    for (let offset = 1; offset <= visible.length; offset++) {
      const candidate = visible[(start + offset) % visible.length];
      if (candidate.id !== activeEntry?.id && !candidate.description?.trim()) return candidate;
    }
    return undefined;
  }, [visible, activeIndex, activeEntry?.id]);

  const otherRoleOptions = useMemo(
    () => roles.filter(item => item.name !== currentRole).map(item => ({ value: item.name, label: item.name || '通用' })),
    [roles, currentRole],
  );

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
                {missingCount} 项未写说明
              </button>
            )}
          </div>
          <button className="btn" type="button" disabled={disabled} onClick={onOpenCollect}>
            <IconPlus width={14} height={14} aria-hidden="true" />
            从模型添加
          </button>
        </header>

        <div className="package-editor__filters">
          <input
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
                {otherRoleOptions.length > 0 && (
                  <FormSelect
                    aria-label="批量移至角色"
                    value=""
                    placeholder="移至角色…"
                    disabled={disabled}
                    options={otherRoleOptions}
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

        <div
          ref={virtual.setElement}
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
                const desc = entry.description?.trim();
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
                      </div>
                      <span
                        className={`package-editor__desc${desc ? '' : ' package-editor__desc--missing'}`}
                        title={desc || entry.sourceKey}
                      >
                        {desc || '未写说明'}
                      </span>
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
            roles={roles}
            currentRole={currentRole}
            disabled={disabled}
            modelOptions={modelOptions}
            previewActor={previewActor}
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
            onPrev={() => { if (activeIndex > 0) selectActive(visible[activeIndex - 1].id); }}
            onNext={() => { if (activeIndex >= 0 && activeIndex < visible.length - 1) selectActive(visible[activeIndex + 1].id); }}
            onNextMissing={() => { if (nextMissingEntry) selectActive(nextMissingEntry.id); }}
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
