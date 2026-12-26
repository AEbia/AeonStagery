import { useId, useRef } from 'react';
import type { PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import { FormSelect } from '../../FormSelect';
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp, IconTrash } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { PerformanceResourcePreview } from './PerformanceResourcePreview';

function formatSummary(preview?: PerformanceItem): string {
  const file = preview?.packageEntry?.file;
  if (!file) return '';
  const parts: string[] = [];
  if (file.durationSeconds !== undefined) parts.push(`${file.durationSeconds.toFixed(1)}s`);
  parts.push(file.format.startsWith('cubism2') ? 'Cubism 2' : 'Cubism 3+');
  if (file.parameterIds.length > 0) parts.push(`${file.parameterIds.length} 个参数`);
  return parts.join(' · ');
}

export function PerformanceEntryDetail({
  entry,
  preview,
  roles,
  currentRole,
  disabled,
  modelOptions,
  previewActor,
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
  roles: readonly PerformancePackageRole[];
  currentRole: string;
  disabled: boolean;
  modelOptions: readonly { value: string; label: string }[];
  previewActor: string;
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
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const name = leafName(entry.sourceKey);
  const meta = formatSummary(preview);
  const roleOptions = roles.map(item => ({ value: item.name, label: item.name || '通用' }));

  const jumpAndFocus = (action: () => void) => {
    action();
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  return (
    <section className="package-detail" aria-label="条目详情">
      <header className="package-detail__header">
        <div className="package-detail__title">
          <h4 title={name}>{name}</h4>
          <span className="package-detail__kind">{entry.kind === 'motion' ? '动作' : '表情'}</span>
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
        <div className="package-detail__key" title={entry.sourceKey}>{entry.sourceKey}</div>
        {meta && <div className="package-detail__facts">{meta}</div>}
        {roles.length > 1 && (
          <label className="package-detail__owner">
            <span>所属角色</span>
            <FormSelect
              aria-label="所属角色"
              value={currentRole}
              disabled={disabled}
              options={roleOptions}
              onChange={target => {
                if (target !== currentRole) onMoveToRole([entry.id], target);
              }}
            />
          </label>
        )}
      </div>

      <div className="package-detail__description">
        <div className="package-detail__description-bar">
          <label htmlFor={`${id}-description`}>
            {entry.kind === 'motion' ? '动作说明' : '表情说明'}
          </label>
          {(canPrev || canNext || hasNextMissing) && (
            <div className="package-detail__nav">
              {hasNextMissing && (
                <button
                  className="btn package-detail__next-missing"
                  type="button"
                  disabled={disabled}
                  onClick={() => jumpAndFocus(onNextMissing)}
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
                    onClick={() => jumpAndFocus(onPrev)}
                  >
                    <IconChevronLeft width={15} height={15} aria-hidden="true" />
                  </button>
                  <button
                    className="btn btn--icon"
                    type="button"
                    aria-label="下一项"
                    title="下一项"
                    disabled={disabled || !canNext}
                    onClick={() => jumpAndFocus(onNext)}
                  >
                    <IconChevronRight width={15} height={15} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        <textarea
          ref={textareaRef}
          id={`${id}-description`}
          aria-label={`${entry.sourceKey} 的说明`}
          rows={4}
          placeholder={entry.kind === 'motion' ? '写一句用途说明，比如「开心挥手打招呼」' : '写一句用途说明，比如「惊讶睁大眼睛」'}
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
