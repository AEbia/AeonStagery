import { useId } from 'react';
import type { PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import type { Live2DRuntimeFamily } from '../../../services/collaboration/assets/Live2DModelEntry';
import { FormSelect } from '../../FormSelect';
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp, IconTrash } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { PerformanceResourcePreview } from './PerformanceResourcePreview';
import { PUBLIC_ROLE, roleDisplayLabel, roleShortLabel } from './workbenchPackageOperations';

function formatSummary(preview?: PerformanceItem, runtimeFamily?: Live2DRuntimeFamily): string {
  const file = preview?.packageEntry?.file;
  const parts: string[] = [];
  if (file?.durationSeconds !== undefined) parts.push(`${file.durationSeconds.toFixed(1)}s`);
  if (file) {
    parts.push(file.format.startsWith('cubism2') ? 'Cubism 2' : 'Cubism 3+');
  } else if (runtimeFamily === 'cubism2' || runtimeFamily === 'cubism3-plus') {
    parts.push(runtimeFamily === 'cubism2' ? 'Cubism 2' : 'Cubism 3+');
  }
  return parts.join(' · ');
}

export function PerformanceEntryDetail({
  entry,
  preview,
  runtimeFamily,
  roles,
  allRolesMode = false,
  disabled,
  modelOptions,
  previewActor,
  fallbackPreviewModel,
  onPreviewActorChange,
  previewOpen,
  onTogglePreview,
  playbackId,
  onDescription,
  onDescriptionFocus,
  onDescriptionBlur,
  onRemove,
  onMoveToRole,
  canPrev,
  canNext,
  hasNextMissing,
  onPrev,
  onNext,
  onNextMissing,
}: {
  entry: PerformancePackageDraftEntry;
  preview?: PerformanceItem;
  runtimeFamily?: Live2DRuntimeFamily;
  roles: readonly PerformancePackageRole[];
  allRolesMode?: boolean;
  disabled: boolean;
  modelOptions: readonly { value: string; label: string; title?: string }[];
  previewActor: string;
  fallbackPreviewModel?: string;
  onPreviewActorChange: (model: string) => void;
  previewOpen: boolean;
  onTogglePreview: () => void;
  playbackId: number;
  onDescription: (id: string, description: string) => void;
  onDescriptionFocus: (id: string) => void;
  onDescriptionBlur: () => void;
  onRemove: (id: string) => void;
  onMoveToRole: (ids: readonly string[], targetRole: string) => void;
  canPrev: boolean;
  canNext: boolean;
  hasNextMissing: boolean;
  onPrev: () => void;
  onNext: () => void;
  onNextMissing: () => void;
}) {
  const id = useId();
  const name = leafName(entry.sourceKey);
  const meta = formatSummary(preview, runtimeFamily);
  const entryOwner = entry.owner ?? PUBLIC_ROLE;
  const namedRoleOptions = roles
    .filter(item => item.name !== PUBLIC_ROLE)
    .map(item => ({ value: item.name, label: item.name }));
  const roleOptions = [
    ...namedRoleOptions,
    { value: PUBLIC_ROLE, label: roleDisplayLabel(PUBLIC_ROLE) },
  ];

  return (
    <section className="package-detail" aria-label="条目详情">
      <header className="package-detail__header">
        <div className="package-detail__title">
          <h4 title={name}>{name}</h4>
          <span className="package-detail__kind">{entry.kind === 'motion' ? '动作' : '表情'}</span>
          {allRolesMode && (
            <span className="package-detail__role-badge">{roleShortLabel(entry.owner)}</span>
          )}
        </div>
        <button
          className="btn btn--icon package-detail__remove"
          type="button"
          aria-label={`移除 ${entry.sourceKey}`}
          title="从当前角色移除"
          disabled={disabled}
          onClick={() => onRemove(entry.id)}
        >
          <IconTrash width={15} height={15} aria-hidden="true" />
        </button>
      </header>

      <div className="package-detail__meta">
        <div className="package-detail__meta-line">
          <span className="package-detail__key" title={entry.sourceKey}>{entry.sourceKey}</span>
          {meta && <span className="package-detail__facts">{meta}</span>}
        </div>
        {roleOptions.length > 1 && (
          <label className="package-detail__owner">
            <span>所属角色</span>
            <FormSelect
              aria-label="所属角色"
              value={entryOwner}
              disabled={disabled}
              options={roleOptions}
              onChange={target => {
                if (target !== entryOwner) onMoveToRole([entry.id], target);
              }}
            />
          </label>
        )}
      </div>

      <div className="package-detail__description">
        <div className="package-detail__description-bar">
          <label htmlFor={`${id}-detail-description`}>
            {entry.kind === 'motion' ? '动作说明' : '表情说明'}
          </label>
          {(canPrev || canNext || hasNextMissing) && (
            <div className="package-detail__nav">
              {hasNextMissing && (
                <button
                  className="btn package-detail__next-missing"
                  type="button"
                  disabled={disabled}
                  onClick={onNextMissing}
                >
                  下一条未写
                </button>
              )}
              {(canPrev || canNext) && (
                <div className="package-detail__step" role="group" aria-label="切换条目">
                  <button
                    className="btn btn--icon"
                    type="button"
                    aria-label="上一项"
                    title="上一项"
                    disabled={disabled || !canPrev}
                    onClick={onPrev}
                  >
                    <IconChevronLeft width={15} height={15} aria-hidden="true" />
                  </button>
                  <button
                    className="btn btn--icon"
                    type="button"
                    aria-label="下一项"
                    title="下一项"
                    disabled={disabled || !canNext}
                    onClick={onNext}
                  >
                    <IconChevronRight width={15} height={15} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        <textarea
          id={`${id}-detail-description`}
          aria-label="完整说明"
          rows={2}
          placeholder={entry.kind === 'motion' ? '约15字用途说明，如「开心挥手打招呼」' : '约15字用途说明，如「惊讶睁大眼睛」'}
          value={entry.description ?? ''}
          disabled={disabled}
          onFocus={() => onDescriptionFocus(entry.id)}
          onBlur={onDescriptionBlur}
          onChange={event => onDescription(entry.id, event.target.value)}
        />
      </div>

      <div className={`package-detail__preview${previewOpen ? ' package-detail__preview--open' : ''}`}>
        <div className="package-detail__preview-bar">
          <span>效果预览</span>
          <button
            className="btn package-detail__preview-toggle"
            type="button"
            aria-expanded={previewOpen}
            onClick={onTogglePreview}
          >
            {previewOpen ? (
              <>
                <IconChevronDown width={14} height={14} aria-hidden="true" />
                <span>收起预览</span>
              </>
            ) : (
              <>
                <IconChevronUp width={14} height={14} aria-hidden="true" />
                <span>展开预览</span>
              </>
            )}
          </button>
        </div>
        {previewOpen && (
          preview ? (
            <PerformanceResourcePreview
              embedded
              item={preview}
              playbackId={playbackId}
              modelOptions={modelOptions}
              actor={previewActor}
              fallbackModel={fallbackPreviewModel}
              onActorChange={onPreviewActorChange}
              onClose={onTogglePreview}
            />
          ) : (
            <div className="package-detail__preview-unavailable">当前条目没有可预览的本地资源。</div>
          )
        )}
      </div>
    </section>
  );
}
