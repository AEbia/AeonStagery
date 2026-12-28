import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconCheck, IconChevronDown, IconChevronLeft, IconInfo, IconPin, IconPlay, IconSearch, IconX } from '../icons';
import { useVirtualSelectOptions } from '../hooks/useVirtualSelectOptions';
import {
  itemOriginOf,
  PUBLIC_ROLE_GROUP,
  searchPerformanceItems,
  type PerformanceItem,
} from './performanceBrowserModel';
import {
  compactPerformanceSections,
  performanceSections,
  performanceVariantName,
  sharedSectionDescription,
  shouldUsePerformanceSections,
} from './performanceNavigation';
import './performanceResources.css';

const AUTO_PREVIEW_STORAGE_KEY = 'aeon:live2d-picker:auto-preview';
const ALL_ROLES = '__all__';

type SourceTab = 'package' | 'native';
type ViewMode = 'grid' | 'list';
export type PerformancePreviewTrigger = 'hover' | 'explicit';

let persistedAutoPreview: boolean | null = null;

function readAutoPreviewPreference(): boolean {
  if (persistedAutoPreview !== null) return persistedAutoPreview;
  try {
    const raw = window.localStorage.getItem(AUTO_PREVIEW_STORAGE_KEY);
    if (raw === 'false') {
      persistedAutoPreview = false;
      return false;
    }
    if (raw === 'true') {
      persistedAutoPreview = true;
      return true;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return true;
}

function writeAutoPreviewPreference(value: boolean): void {
  persistedAutoPreview = value;
  try {
    window.localStorage.setItem(AUTO_PREVIEW_STORAGE_KEY, String(value));
  } catch {
    // Ignore restricted storage environments.
  }
}

/** Reset persisted auto-preview state (for isolated unit tests). */
export function resetPerformancePickerPreferences(): void {
  persistedAutoPreview = null;
  try {
    window.localStorage.removeItem(AUTO_PREVIEW_STORAGE_KEY);
  } catch {
    // Ignore restricted storage environments.
  }
}

interface RoleOption {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly owner?: string;
  readonly count: number;
  readonly isCurrent: boolean;
}

type FlatRow =
  | { readonly kind: 'header'; readonly id: string; readonly label: string; readonly count: number; readonly description?: string }
  | { readonly kind: 'item'; readonly id: string; readonly item: PerformanceItem; readonly description?: string };

interface Props {
  items: readonly PerformanceItem[];
  kind?: 'motion' | 'expression';
  onSelect?: (item: PerformanceItem) => void;
  onPreview?: (item: PerformanceItem, trigger?: PerformancePreviewTrigger) => void;
  onDetails?: (item: PerformanceItem) => void;
  onBindModelOwner?: (owner: string) => void | Promise<void>;
  boundModelOwner?: string;
  value?: string;
  disabled?: boolean;
}

function buildRoleOptions(sourceItems: readonly PerformanceItem[], source: SourceTab): RoleOption[] {
  const byGroup = new Map<string, { items: PerformanceItem[]; owner?: string; isCurrent: boolean }>();
  for (const item of sourceItems) {
    const existing = byGroup.get(item.group);
    if (existing) {
      existing.items.push(item);
      if (!existing.owner && item.owner) existing.owner = item.owner;
    } else {
      byGroup.set(item.group, {
        items: [item],
        owner: item.owner,
        isCurrent: item.group === '当前角色' || Boolean(item.isCurrentCharacter),
      });
    }
  }
  const options: RoleOption[] = [];
  for (const [groupName, bucket] of byGroup) {
    const owner = bucket.owner;
    const isCurrent = groupName === '当前角色';
    const label = isCurrent && owner ? `当前角色 · ${owner}` : groupName;
    options.push({
      id: groupName,
      label,
      shortLabel: label,
      owner,
      count: bucket.items.length,
      isCurrent,
    });
  }
  if (options.length > 1) {
    const allLabel = source === 'package' ? '全部角色' : '全部自带';
    options.push({
      id: ALL_ROLES,
      label: allLabel,
      shortLabel: allLabel,
      count: sourceItems.length,
      isCurrent: false,
    });
  }
  return options;
}

/** Compact, Stage-visible performance browser with orthogonal Source + Character navigation and virtualization. */
export function PerformanceBrowser({
  items,
  kind,
  onSelect,
  onPreview,
  onDetails,
  onBindModelOwner,
  boundModelOwner,
  value,
  disabled = false,
}: Props) {
  const resolvedKind = kind ?? items[0]?.kind ?? 'motion';
  const isExpression = resolvedKind === 'expression';

  const packageItems = useMemo(() => items.filter(item => itemOriginOf(item) === 'package'), [items]);
  const nativeItems = useMemo(() => items.filter(item => itemOriginOf(item) === 'native'), [items]);
  const hasBothSources = packageItems.length > 0 && nativeItems.length > 0;
  const selectedItem = useMemo(() => (value ? items.find(item => item.key === value) : undefined), [items, value]);

  const [sourceChoice, setSourceChoice] = useState<SourceTab>(() => {
    if (selectedItem) {
      const origin = itemOriginOf(selectedItem);
      if (origin === 'package' || origin === 'native') return origin;
    }
    return packageItems.length > 0 ? 'package' : 'native';
  });
  const activeSource: SourceTab = sourceChoice === 'package'
    ? (packageItems.length > 0 ? 'package' : 'native')
    : (nativeItems.length > 0 ? 'native' : 'package');

  const sourceItems = activeSource === 'package' ? packageItems : nativeItems;
  const roleOptions = useMemo(() => buildRoleOptions(sourceItems, activeSource), [sourceItems, activeSource]);
  const concreteRoleCount = useMemo(
    () => roleOptions.filter(option => option.id !== ALL_ROLES).length,
    [roleOptions],
  );
  const hasMatchedCurrent = useMemo(
    () => roleOptions.some(option => option.id === '当前角色'),
    [roleOptions],
  );

  const [search, setSearch] = useState('');
  const [roleChoice, setRoleChoice] = useState<string>(() => {
    if (selectedItem && itemOriginOf(selectedItem) === activeSource) return selectedItem.group;
    return roleOptions[0]?.id ?? '';
  });
  const [choosingRole, setChoosingRole] = useState(() => {
    if (selectedItem && itemOriginOf(selectedItem) === activeSource) return false;
    return !hasMatchedCurrent && concreteRoleCount > 1;
  });
  const [section, setSection] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [autoPreview, setAutoPreview] = useState<boolean>(readAutoPreviewPreference);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [bindingOwner, setBindingOwner] = useState<string | null>(null);
  const userTouchedScope = useRef(false);
  const restoredForKey = useRef<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listViewportRef = useRef<HTMLDivElement | null>(null);

  const activeRole = roleOptions.some(option => option.id === roleChoice)
    ? roleChoice
    : (roleOptions[0]?.id ?? '');
  const activeRoleOption = roleOptions.find(option => option.id === activeRole);

  // When catalog items finish loading asynchronously after mount, restore the selected value's
  // source/role/section context once without overriding any explicit user interaction.
  useEffect(() => {
    if (!items.length || userTouchedScope.current) return;
    const restoreSignature = `${value ?? ''}:${items.length}:${packageItems.length}:${nativeItems.length}`;
    if (restoredForKey.current === restoreSignature) return;
    restoredForKey.current = restoreSignature;

    const targetOrigin: SourceTab = selectedItem && (itemOriginOf(selectedItem) === 'package' || itemOriginOf(selectedItem) === 'native')
      ? itemOriginOf(selectedItem) as SourceTab
      : packageItems.length > 0 ? 'package' : 'native';
    setSourceChoice(targetOrigin);

    const targetSourceItems = targetOrigin === 'package' ? packageItems : nativeItems;
    const targetRoles = buildRoleOptions(targetSourceItems, targetOrigin);
    const targetConcreteCount = targetRoles.filter(option => option.id !== ALL_ROLES).length;
    const targetHasCurrent = targetRoles.some(option => option.id === '当前角色');

    if (selectedItem && itemOriginOf(selectedItem) === targetOrigin) {
      const targetRole = selectedItem.group;
      setRoleChoice(targetRole);
      setChoosingRole(false);
      const roleBucket = targetSourceItems.filter(item => item.group === targetRole);
      const rawSections = performanceSections(roleBucket);
      if (shouldUsePerformanceSections(roleBucket, rawSections)) {
        const compacted = compactPerformanceSections(rawSections);
        const ownerSection = compacted.find(part => part.items.some(item => item.key === selectedItem.key));
        setSection(ownerSection?.id ?? null);
      } else {
        setSection(null);
      }
    } else {
      setRoleChoice(targetRoles[0]?.id ?? '');
      setChoosingRole(!targetHasCurrent && targetConcreteCount > 1);
      setSection(null);
    }
  }, [items, packageItems, nativeItems, selectedItem, value]);

  const isSearching = search.trim().length > 0;

  const roleFiltered = useMemo(() => {
    if (activeRole === ALL_ROLES) return sourceItems;
    return sourceItems.filter(item => item.group === activeRole);
  }, [sourceItems, activeRole]);

  const rawSections = useMemo(() => performanceSections(roleFiltered), [roleFiltered]);
  const sectionsEligible = useMemo(
    () => !isSearching && activeRole !== ALL_ROLES && shouldUsePerformanceSections(roleFiltered, rawSections),
    [isSearching, activeRole, roleFiltered, rawSections],
  );
  const sections = useMemo(
    () => (sectionsEligible ? compactPerformanceSections(rawSections) : []),
    [sectionsEligible, rawSections],
  );
  const selectedSection = sectionsEligible ? sections.find(part => part.id === section) : undefined;
  const showingSectionGrid = !isSearching && !choosingRole && sectionsEligible && viewMode === 'grid' && !selectedSection;

  const searchGroups = useMemo(
    () => (isSearching ? searchPerformanceItems(items, search, value) : []),
    [isSearching, items, search, value],
  );

  const multiplePackagesInView = useMemo(() => {
    const namespaces = new Set<string>();
    for (const item of packageItems) {
      if (item.namespace) namespaces.add(item.namespace);
    }
    return namespaces.size > 1;
  }, [packageItems]);

  const flatRows = useMemo<FlatRow[]>(() => {
    if (isSearching) {
      const rows: FlatRow[] = [];
      const showHeaders = searchGroups.length > 1 || (searchGroups.length === 1 && hasBothSources);
      for (const group of searchGroups) {
        if (showHeaders) {
          rows.push({ kind: 'header', id: `header:${group.id}`, label: group.label, count: group.items.length });
        }
        for (const item of group.items) {
          rows.push({ kind: 'item', id: item.id, item, description: ' ' });
        }
      }
      return rows;
    }
    const listItems = selectedSection ? selectedSection.items : roleFiltered;
    return listItems.map(item => ({
      kind: 'item' as const,
      id: item.id,
      item,
      description: (item.description?.trim() || activeRole === ALL_ROLES || multiplePackagesInView) ? ' ' : undefined,
    }));
  }, [isSearching, searchGroups, hasBothSources, selectedSection, roleFiltered, activeRole, multiplePackagesInView]);

  const totalItemCount = useMemo(
    () => (isSearching
      ? searchGroups.reduce((sum, group) => sum + group.items.length, 0)
      : (selectedSection ? selectedSection.items.length : roleFiltered.length)),
    [isSearching, searchGroups, selectedSection, roleFiltered.length],
  );

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of flatRows) {
      if (row.kind !== 'item') continue;
      counts.set(row.item.name, (counts.get(row.item.name) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  }, [flatRows]);

  const selectableIndices = useMemo(() => {
    const result: number[] = [];
    flatRows.forEach((row, index) => {
      if (row.kind === 'item') result.push(index);
    });
    return result;
  }, [flatRows]);

  // Keep activeIndex pointing to the currently selected item (or first selectable row when searching).
  useEffect(() => {
    if (choosingRole || showingSectionGrid) {
      setActiveIndex(-1);
      return;
    }
    const selectedIdx = value ? flatRows.findIndex(row => row.kind === 'item' && row.item.key === value) : -1;
    if (selectedIdx >= 0) {
      setActiveIndex(selectedIdx);
    } else if (isSearching && selectableIndices.length > 0) {
      setActiveIndex(selectableIndices[0]);
    } else {
      setActiveIndex(-1);
    }
  }, [choosingRole, showingSectionGrid, flatRows, value, isSearching, selectableIndices]);

  const virtual = useVirtualSelectOptions(flatRows, activeIndex, !choosingRole && !showingSectionGrid);
  const { setElement: setVirtualElement } = virtual;

  const setListRef = useCallback((element: HTMLDivElement | null) => {
    listViewportRef.current = element;
    setVirtualElement(element);
  }, [setVirtualElement]);

  // Scroll the highlighted item into view for non-virtualized lists (<= 100 rows).
  useEffect(() => {
    if (choosingRole || showingSectionGrid || activeIndex < 0 || virtual.virtualized) return;
    const rowEl = listViewportRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    rowEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, choosingRole, showingSectionGrid, virtual.virtualized]);

  const accessibleName = (item: PerformanceItem) => {
    const base = duplicateNames.has(item.name) && item.key !== item.name ? `${item.name} · ${item.key}` : item.name;
    const desc = item.description?.trim();
    return desc ? `${desc} (${base})` : base;
  };

  const previewLabel = (item: PerformanceItem) => {
    return duplicateNames.has(item.name) && item.key !== item.name ? `${item.name} · ${item.key}` : item.name;
  };

  const switchSource = (next: SourceTab) => {
    userTouchedScope.current = true;
    setSourceChoice(next);
    setSection(null);
    const nextItems = next === 'package' ? packageItems : nativeItems;
    const nextRoles = buildRoleOptions(nextItems, next);
    const nextConcreteCount = nextRoles.filter(option => option.id !== ALL_ROLES).length;
    const nextHasCurrent = nextRoles.some(option => option.id === '当前角色');
    setRoleChoice(nextRoles[0]?.id ?? '');
    setChoosingRole(!nextHasCurrent && nextConcreteCount > 1);
  };

  const selectRole = (roleId: string) => {
    userTouchedScope.current = true;
    setRoleChoice(roleId);
    setChoosingRole(false);
    setSection(null);
  };

  const stepActive = (direction: 1 | -1 | 'first' | 'last', focusRowButton: boolean) => {
    if (!selectableIndices.length) return;
    let nextIndex: number;
    if (direction === 'first') {
      nextIndex = selectableIndices[0];
    } else if (direction === 'last') {
      nextIndex = selectableIndices[selectableIndices.length - 1];
    } else {
      const currentPos = selectableIndices.indexOf(activeIndex);
      const nextPos = currentPos < 0
        ? (direction === 1 ? 0 : selectableIndices.length - 1)
        : (currentPos + direction + selectableIndices.length) % selectableIndices.length;
      nextIndex = selectableIndices[nextPos];
    }
    setActiveIndex(nextIndex);
    const row = flatRows[nextIndex];
    if (row?.kind === 'item' && autoPreview && !disabled) {
      onPreview?.(row.item, 'hover');
    }
    if (focusRowButton) {
      requestAnimationFrame(() => {
        listViewportRef.current?.querySelector<HTMLButtonElement>(`[data-option-index="${nextIndex}"] [data-resource-row]`)?.focus();
      });
    }
  };

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && search) {
      event.preventDefault();
      event.stopPropagation();
      setSearch('');
      return;
    }
    if (choosingRole || showingSectionGrid) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      stepActive(1, false);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      stepActive(-1, false);
      return;
    }
    if (event.key === 'Enter' && activeIndex >= 0) {
      const row = flatRows[activeIndex];
      if (row?.kind === 'item' && !disabled) {
        event.preventDefault();
        if (onSelect && !row.item.browseOnly) onSelect(row.item);
        else onPreview?.(row.item, 'explicit');
      }
    }
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      stepActive(1, true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      stepActive(-1, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      stepActive('first', true);
    } else if (event.key === 'End') {
      event.preventDefault();
      stepActive('last', true);
    }
  };

  const handleBindOwner = async (owner: string) => {
    if (!onBindModelOwner || disabled || bindingOwner) return;
    setBindingOwner(owner);
    try {
      await onBindModelOwner(owner);
      userTouchedScope.current = true;
      setRoleChoice('当前角色');
      setSection(null);
      setChoosingRole(false);
    } finally {
      setBindingOwner(null);
    }
  };

  const sourceLabel = activeSource === 'package' ? '动作包' : '模型自带';
  const showToolsRow = hasBothSources || concreteRoleCount > 1 || sectionsEligible || Boolean(onPreview);

  const renderSecondaryText = (item: PerformanceItem): string => {
    const origin = itemOriginOf(item);
    const primaryName = selectedSection ? performanceVariantName(item.name) : item.name;
    const desc = item.description?.trim();
    const parts: string[] = [];

    if (desc) {
      parts.push(primaryName);
    }

    const showContextBadge = isSearching || activeRole === ALL_ROLES;
    if (showContextBadge) {
      if (origin === 'package') {
        const pkgLabel = item.packageName ?? item.namespace;
        const roleTag = item.owner || PUBLIC_ROLE_GROUP;
        if (pkgLabel) parts.push(`${pkgLabel} · ${roleTag}`);
        else parts.push(roleTag);
      } else {
        parts.push(item.owner ? `模型自带 · ${item.owner}` : '模型自带');
      }
    } else if (origin === 'package' && multiplePackagesInView) {
      parts.push(item.packageName ?? item.namespace ?? item.source);
    }

    const duplicateKey = duplicateNames.has(item.name) && item.key !== item.name;
    if (duplicateKey && !parts.includes(item.key)) {
      parts.push(item.key);
    }
    if (item.browseOnly && !parts.includes(item.source)) {
      parts.push(item.source);
    }
    return parts.join(' · ');
  };

  return (
    <div className="performance-browser">
      <div className="performance-browser__controls">
        <div className="performance-browser__search">
          <IconSearch className="performance-browser__search-icon" width={14} height={14} aria-hidden="true" />
          <input
            ref={searchInputRef}
            className="performance-browser__search-input"
            type="search"
            aria-label={isExpression ? '搜索表情或说明' : '搜索动作或说明'}
            placeholder={isExpression ? '搜索表情名称或说明…' : '搜索动作名称或说明…'}
            value={search}
            onChange={event => {
              setSearch(event.target.value);
              if (event.target.value.trim()) setChoosingRole(false);
            }}
            onKeyDown={handleSearchKeyDown}
          />
          {search && (
            <button
              type="button"
              className="btn btn--icon performance-browser__search-clear"
              aria-label="清空搜索"
              onClick={() => { setSearch(''); searchInputRef.current?.focus(); }}
            >
              <IconX width={12} height={12} aria-hidden="true" />
            </button>
          )}
        </div>

        {showToolsRow && (
          <div className="performance-browser__tools">
            {hasBothSources && (
              <div className="performance-browser__sources" role="group" aria-label="来源切换">
                <button
                  type="button"
                  className="performance-browser__source-btn"
                  aria-pressed={activeSource === 'package'}
                  data-active={activeSource === 'package' || undefined}
                  onClick={() => { setSearch(''); switchSource('package'); }}
                >
                  <span>动作包</span>
                  <span className="performance-browser__source-count">{packageItems.length}</span>
                </button>
                <button
                  type="button"
                  className="performance-browser__source-btn"
                  aria-pressed={activeSource === 'native'}
                  data-active={activeSource === 'native' || undefined}
                  onClick={() => { setSearch(''); switchSource('native'); }}
                >
                  <span>模型自带</span>
                  <span className="performance-browser__source-count">{nativeItems.length}</span>
                </button>
              </div>
            )}

            {concreteRoleCount > 1 && (
              <button
                type="button"
                className="performance-browser__group-trigger"
                data-active={choosingRole || undefined}
                aria-label={choosingRole ? '返回列表' : `${activeRoleOption?.label ?? activeRole} · 切换角色`}
                title={choosingRole ? '返回列表' : '切换角色分组'}
                onClick={() => {
                  userTouchedScope.current = true;
                  setChoosingRole(current => !current);
                  setSearch('');
                }}
              >
                {choosingRole ? (
                  <>
                    <IconChevronLeft width={12} height={12} aria-hidden="true" />
                    <span>返回</span>
                  </>
                ) : (
                  <>
                    <span className="performance-browser__group-label">{activeRoleOption?.shortLabel ?? activeRole}</span>
                    <IconChevronDown className="performance-browser__group-chevron" width={12} height={12} aria-hidden="true" />
                  </>
                )}
              </button>
            )}

            <div className="performance-browser__tools-right">
              {sectionsEligible && !isSearching && !choosingRole && (
                <button
                  type="button"
                  className="performance-browser__view-toggle"
                  aria-label={viewMode === 'grid' ? '切换为列表视图' : '切换为分类格子视图'}
                  title={viewMode === 'grid' ? '查看完整列表' : '按分类格子查看'}
                  onClick={() => {
                    setViewMode(mode => mode === 'grid' ? 'list' : 'grid');
                    setSection(null);
                  }}
                >
                  {viewMode === 'grid' ? '列表' : '格子'}
                </button>
              )}
              {onPreview && (
                <label
                  className="performance-browser__auto"
                  title="开启后，悬停或方向键切换条目时自动预览"
                >
                  <input
                    type="checkbox"
                    checked={autoPreview}
                    onChange={event => {
                      const next = event.target.checked;
                      setAutoPreview(next);
                      writeAutoPreviewPreference(next);
                    }}
                  />
                  <span>自动预览</span>
                </label>
              )}
            </div>
          </div>
        )}
      </div>

      {choosingRole ? (
        <div className="performance-browser__scroll custom-scrollbar">
          {!hasMatchedCurrent && concreteRoleCount > 1 && (
            <p className="performance-browser__hint">
              未自动匹配到当前角色，请选择角色{onBindModelOwner ? '或点击图钉设为模型默认角色' : ''}。
            </p>
          )}
          <div className="performance-browser__grid">
            {roleOptions.map(option => {
              const isBound = Boolean(option.owner && boundModelOwner && option.owner === boundModelOwner);
              return (
                <div
                  key={option.id}
                  className="performance-browser__tile-wrap"
                  data-active={option.id === activeRole || undefined}
                >
                  <button
                    type="button"
                    className="performance-browser__tile"
                    aria-label={`${option.label} (${option.count})`}
                    data-active={option.id === activeRole || undefined}
                    onClick={() => selectRole(option.id)}
                  >
                    <span className="performance-browser__tile-title">{option.label}</span>
                    <span className="performance-browser__tile-count" aria-hidden="true">{option.count}</span>
                  </button>
                  {option.owner && onBindModelOwner && (
                    <button
                      type="button"
                      className="btn btn--icon performance-browser__pin"
                      data-bound={isBound || undefined}
                      disabled={disabled || bindingOwner !== null}
                      aria-label={isBound ? `${option.owner} 已设为当前模型默认角色` : `将 ${option.owner} 设为当前模型默认角色`}
                      title={isBound ? '已设为当前模型默认角色' : '设为当前模型默认角色'}
                      onClick={event => {
                        event.stopPropagation();
                        void handleBindOwner(option.owner!);
                      }}
                    >
                      <IconPin width={12} height={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : showingSectionGrid ? (
        <div className="performance-browser__scroll custom-scrollbar">
          <div className="performance-browser__grid">
            {sections.map(part => {
              const sharedDesc = sharedSectionDescription(part);
              return (
                <button
                  type="button"
                  className="performance-browser__tile performance-browser__section"
                  key={part.id}
                  onClick={() => setSection(part.id)}
                >
                  <span className="performance-browser__section-head">
                    <strong className="performance-browser__tile-title">{part.label}</strong>
                    <span className="performance-browser__tile-count">{part.items.length}</span>
                  </span>
                  {sharedDesc && (
                    <small className="performance-browser__section-desc">{sharedDesc}</small>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <>
          {selectedSection && (
            <div className="performance-browser__subbar">
              <button
                type="button"
                className="performance-browser__back"
                onClick={() => setSection(null)}
              >
                <IconChevronLeft width={13} height={13} aria-hidden="true" />
                <span>{isExpression ? '返回表情分类' : '返回动作分类'}</span>
              </button>
              <span className="performance-browser__breadcrumb" title={`${sourceLabel} / ${activeRoleOption?.label ?? activeRole} / ${selectedSection.label}`}>
                <span>{sourceLabel}</span>
                {activeRoleOption && (
                  <>
                    <span className="performance-browser__crumb-sep">/</span>
                    <span>{activeRoleOption.shortLabel}</span>
                  </>
                )}
                <span className="performance-browser__crumb-sep">/</span>
                <strong className="performance-browser__subbar-title">{selectedSection.label}</strong>
              </span>
            </div>
          )}

          <div
            ref={setListRef}
            className="performance-browser__list custom-scrollbar"
            role="group"
            aria-label="可选项"
            onScroll={virtual.virtualized ? virtual.onScroll : undefined}
            onKeyDown={handleListKeyDown}
          >
            <div style={virtual.virtualized ? { position: 'relative', height: virtual.totalHeight } : undefined}>
              {virtual.indices.map(index => {
                const row = flatRows[index];
                if (!row) return null;
                if (row.kind === 'header') {
                  return (
                    <div
                      key={row.id}
                      data-option-index={index}
                      className="performance-browser__divider"
                      role="presentation"
                      style={virtual.virtualized ? { position: 'absolute', top: virtual.offsets[index], left: 0, right: 0 } : undefined}
                    >
                      <span>{row.label}</span>
                      <span className="performance-browser__divider-count">{row.count}</span>
                    </div>
                  );
                }

                const { item } = row;
                const selected = item.key === value;
                const active = index === activeIndex;
                const desc = item.description?.trim();
                const primaryName = selectedSection ? performanceVariantName(item.name) : item.name;
                const primaryText = desc || primaryName;
                const secondaryText = renderSecondaryText(item);

                return (
                  <div
                    key={row.id}
                    data-option-index={index}
                    className="performance-browser__row"
                    data-selected={selected || undefined}
                    data-active={active || undefined}
                    data-browse-only={item.browseOnly || undefined}
                    style={virtual.virtualized ? { position: 'absolute', top: virtual.offsets[index], left: 0, right: 0 } : undefined}
                  >
                    <button
                      type="button"
                      data-resource-row
                      disabled={disabled}
                      aria-label={accessibleName(item)}
                      className="performance-browser__choose"
                      title={item.key}
                      aria-disabled={onSelect && item.browseOnly ? true : undefined}
                      onMouseEnter={() => {
                        setActiveIndex(current => current === index ? current : index);
                        if (autoPreview && !disabled) onPreview?.(item, 'hover');
                      }}
                      onFocus={() => {
                        setActiveIndex(current => current === index ? current : index);
                        if (autoPreview && !disabled) onPreview?.(item, 'hover');
                      }}
                      onClick={() => {
                        if (disabled) return;
                        if (onSelect && !item.browseOnly) onSelect(item);
                        else onPreview?.(item, 'explicit');
                      }}
                    >
                      <span className="performance-browser__name-line">
                        <strong className={`performance-browser__primary${desc ? ' performance-browser__primary--desc' : ''}`}>
                          {primaryText}
                        </strong>
                        {selected && <IconCheck className="performance-browser__check" width={13} height={13} aria-hidden="true" />}
                      </span>
                      {secondaryText && <small className="performance-browser__secondary">{secondaryText}</small>}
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
                            aria-label={`预览 ${previewLabel(item)}`}
                            title="预览"
                            onClick={() => onPreview(item, 'explicit')}
                          >
                            <IconPlay width={12} height={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {totalItemCount === 0 && (
              <p className="performance-browser__empty">
                {isSearching ? '没找到匹配项，换个关键词试试' : '这里还没有可用项'}
              </p>
            )}
          </div>

          <div className="performance-browser__footer">
            <span className="performance-browser__total">
              {isSearching ? `匹配 ${totalItemCount} 项` : `共 ${totalItemCount} 项`}
            </span>
            {!isSearching && activeRoleOption && concreteRoleCount > 1 && (
              <span className="performance-browser__scope-note">{sourceLabel} · {activeRoleOption.shortLabel}</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
