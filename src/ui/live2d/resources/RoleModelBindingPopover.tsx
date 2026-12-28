import { useId, useRef, useState } from 'react';
import { IconCheck, IconChevronDown } from '../../icons';
import { useOutsidePointerDown } from '../../hooks/useOutsidePointerDown';
import { matchPerformanceOwner } from '../performanceBrowserModel';
import type { SceneModelOption } from './workbenchSceneModels';

export function RoleModelBindingPopover({
  roleName,
  sceneModels,
  modelOwners,
  disabled,
  onBindModelOwner,
}: {
  roleName: string;
  sceneModels: readonly SceneModelOption[];
  modelOwners: Readonly<Record<string, string>>;
  disabled: boolean;
  onBindModelOwner: (model: string, owner: string) => Promise<void>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useOutsidePointerDown(rootRef, () => setOpen(false));

  if (!roleName || !sceneModels.length) return null;

  const boundModels = sceneModels.filter(item => modelOwners[item.model] === roleName);
  const autoMatchedCount = sceneModels.filter(item => {
    if (modelOwners[item.model]) return false;
    return matchPerformanceOwner(item.model, [roleName], item.characterId, item.characterName) === roleName;
  }).length;
  const totalCount = boundModels.length + autoMatchedCount;

  return (
    <div ref={rootRef} className="role-binding">
      <button
        type="button"
        className={`btn role-binding__trigger${boundModels.length > 0 ? ' role-binding__trigger--active' : ''}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        title="将同一角色的不同模型或服装关联到此角色，切换模型后即可直接匹配本角色动作"
        onClick={() => setOpen(value => !value)}
      >
        <span>关联模型{totalCount > 0 ? ` (${totalCount})` : ''}</span>
        <IconChevronDown width={12} height={12} aria-hidden="true" />
      </button>
      {open && (
        <div id={id} className="role-binding__popover" role="dialog" aria-label={`为「${roleName}」关联项目模型`}>
          <div className="role-binding__head">
            <strong>关联模型到「{roleName}」</strong>
            <span>勾选后，该模型在动作选择中默认优先使用此角色动作</span>
          </div>
          <div className="role-binding__list">
            {sceneModels.map(item => {
              const explicitOwner = modelOwners[item.model];
              const isBound = explicitOwner === roleName;
              const boundOther = Boolean(explicitOwner && explicitOwner !== roleName);
              const autoMatched = !explicitOwner
                && matchPerformanceOwner(item.model, [roleName], item.characterId, item.characterName) === roleName;
              return (
                <label key={item.model} className="role-binding__item" title={item.model}>
                  <input
                    type="checkbox"
                    checked={isBound}
                    disabled={disabled}
                    onChange={() => {
                      void onBindModelOwner(item.model, isBound ? '' : roleName);
                    }}
                  />
                  <span className="role-binding__info">
                    <strong>{item.label}</strong>
                    <small>
                      {isBound
                        ? '已固定关联到此角色'
                        : boundOther
                          ? `当前关联：${explicitOwner}`
                          : autoMatched
                            ? '已按名称自动匹配'
                            : '未关联'}
                    </small>
                  </span>
                  {(isBound || autoMatched) && (
                    <IconCheck className="role-binding__check" width={13} height={13} aria-hidden="true" />
                  )}
                </label>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
