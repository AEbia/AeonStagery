import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import type { Live2DRuntimeFamily } from '../../../services/collaboration/assets/Live2DModelEntry';
import { FormSelect } from '../../FormSelect';
import { IconCheck, IconPlus, IconX } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { modelResourceCandidate, savedResourceCandidate, packageSelectionIdentity, type PackageResourceCandidate } from '../performancePackageSelection';
import type { PerformancePackageEditor } from './usePerformancePackageEditor';
import { PerformancePackageTransfer } from './PerformancePackageTransfer';
import { PerformanceRoleEditor } from './PerformanceRoleEditor';
import { PerformanceResourcePreview } from './PerformanceResourcePreview';
import { RoleModelBindingPopover } from './RoleModelBindingPopover';
import { InAppConfirmDialog } from './InAppConfirmDialog';
import { findMatchingSceneModel } from './workbenchSceneModels';
import {
  ALL_ROLES,
  PUBLIC_ROLE,
  autoCreateRolesFromCandidates,
  collectEntriesIntoRole,
  formatSkippedNotice,
  isValidRoleName,
  moveEntriesToRole,
  roleDisplayLabel,
} from './workbenchPackageOperations';
import '../performancePackageWorkspace.css';

const PICK_LOCAL_MODEL = '__pick_local__';

export function PerformancePackageWorkspace({
  editor,
  modelOptions,
  previewActor,
  collectPreview,
  initialRole,
  initialEntryId,
  onPreviewActorChange,
  onPreview,
  onDismissPreview,
}: {
  editor: PerformancePackageEditor;
  modelOptions: readonly { value: string; label: string; title?: string }[];
  previewActor: string;
  collectPreview: { item: PerformanceItem; playbackId: number } | null;
  initialRole?: string;
  initialEntryId?: string;
  onPreviewActorChange: (model: string) => void;
  onPreview: (item: PerformanceItem) => void;
  onDismissPreview: () => void;
}) {
  const { current: draft, busy, models, session, sceneModels, recentModels } = editor;
  const [entered, setEntered] = useState(() => Boolean(draft?.baseManifest || draft?.name.trim() || draft?.roles.length || editor.canUndo || editor.canRedo));
  const [mode, setMode] = useState<'edit' | 'collect'>('edit');
  const [newPackageName, setNewPackageName] = useState('');
  const [roleChoice, setRoleChoice] = useState<string | undefined>(initialRole);
  const [newRole, setNewRole] = useState('');
  const [addingRole, setAddingRole] = useState(false);
  const [renamingRole, setRenamingRole] = useState<string>();
  const [roleRename, setRoleRename] = useState('');
  const [confirmRemoveRole, setConfirmRemoveRole] = useState<{ name: string; count: number } | null>(null);
  const [notice, setNotice] = useState('');
  const [sourceChoices, setSourceChoices] = useState<ReadonlyMap<string, string>>(new Map());
  const removed = useRef(new Map<string, PerformancePackageDraftEntry>());

  useEffect(() => {
    if (initialRole !== undefined) {
      setRoleChoice(initialRole);
    }
  }, [initialRole]);

  const namedRoles = useMemo(() => (draft?.roles ?? []).filter(item => item.name !== PUBLIC_ROLE), [draft?.roles]);
  const publicRole = useMemo(() => (draft?.roles ?? []).find(item => item.name === PUBLIC_ROLE), [draft?.roles]);
  const allRolesMode = roleChoice === ALL_ROLES && Boolean(draft && (draft.roles.length > 1 || draft.entries.length > 0));
  const role = allRolesMode
    ? undefined
    : draft?.roles.find(item => item.name === roleChoice) ?? namedRoles[0] ?? publicRole;
  const activeRoleKey = allRolesMode ? ALL_ROLES : (role?.name ?? '');
  const roleName = allRolesMode ? roleDisplayLabel(ALL_ROLES) : roleDisplayLabel(role?.name ?? PUBLIC_ROLE);

  const loadedModelKeys = useMemo(() => [...models.keys()], [models]);
  const defaultSource = loadedModelKeys[0] ?? (draft?.baseManifest ? '__package__' : '');
  const sourceChoice = sourceChoices.get(role?.name ?? '') ?? defaultSource;
  const modelOwners = useMemo(() => session?.state.modelOwners ?? {}, [session?.state.modelOwners]);

  const sceneLabelByModel = useMemo(
    () => new Map(sceneModels.map(item => [item.model, item.label])),
    [sceneModels],
  );

  const savedCandidates = useMemo(() => {
    const active = session?.packages?.find(item => item.id === draft?.id);
    if (active) {
      const root = active.root.replace(/\\/g, '/').replace(/\/+$/, '');
      return (active.manifest.performanceResources?.entries ?? []).map(entry => savedResourceCandidate(entry, active.manifest.template.id, root));
    }
    const manifest = session?.manifests.find(item => item.template.id === draft?.id);
    const reference = session?.state.packages.find(item => item.id === draft?.id)?.manifest;
    if (!manifest || !reference) return [];
    const root = reference.slice(0, reference.lastIndexOf('/'));
    return (manifest.performanceResources?.entries ?? []).map(entry => savedResourceCandidate(entry, manifest.template.id, root));
  }, [session, draft?.id]);

  const modelCandidates = useMemo(
    () => new Map([...models].map(([model, result]) => [model, result.entries.map(entry => modelResourceCandidate(model, entry))])),
    [models],
  );

  const runtimeFamilyBySource = useMemo(() => {
    const map = new Map<string, Live2DRuntimeFamily>();
    for (const [model, result] of models) {
      for (const entry of result.entries) {
        const candidate = modelResourceCandidate(model, entry);
        map.set(candidate.id, entry.modelSource.runtimeFamily);
      }
    }
    return map;
  }, [models]);

  const roleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of draft?.entries ?? []) counts.set(entry.owner ?? PUBLIC_ROLE, (counts.get(entry.owner ?? PUBLIC_ROLE) ?? 0) + 1);
    return counts;
  }, [draft?.entries]);

  const roleMissingCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of draft?.entries ?? []) {
      if (!entry.description?.trim()) counts.set(entry.owner ?? PUBLIC_ROLE, (counts.get(entry.owner ?? PUBLIC_ROLE) ?? 0) + 1);
    }
    return counts;
  }, [draft?.entries]);

  const otherOwners = useMemo(() => {
    const map = new Map<string, string[]>();
    const currentOwner = role?.name ?? PUBLIC_ROLE;
    for (const entry of draft?.entries ?? []) {
      const owner = entry.owner ?? PUBLIC_ROLE;
      if (owner === currentOwner) continue;
      const key = JSON.stringify([entry.kind, entry.sourceKey]);
      const label = owner || '公共';
      const list = map.get(key);
      if (!list) map.set(key, [label]);
      else if (!list.includes(label)) list.push(label);
    }
    return map;
  }, [draft?.entries, role?.name]);

  const candidates = sourceChoice === '__package__' ? savedCandidates : modelCandidates.get(sourceChoice) ?? [];
  const previewBySource = useMemo(
    () => new Map([...savedCandidates, ...[...modelCandidates.values()].flat()].map(item => [item.id, item.preview])),
    [savedCandidates, modelCandidates],
  );

  const fallbackPreviewModel = useMemo(
    () => findMatchingSceneModel(role?.name ?? '', sceneModels, modelOwners),
    [role?.name, sceneModels, modelOwners],
  );

  const sourceOptions = useMemo(() => {
    const options: { value: string; label: string; title?: string }[] = [];
    const seen = new Set<string>();
    if (draft?.baseManifest) {
      options.push({ value: '__package__', label: '当前动作包内' });
      seen.add('__package__');
    }
    for (const value of loadedModelKeys) {
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: sceneLabelByModel.get(value) ?? leafName(value), title: value });
    }
    for (const item of sceneModels) {
      if (seen.has(item.model)) continue;
      seen.add(item.model);
      options.push({ value: item.model, label: `场景 · ${item.label}`, title: item.model });
    }
    for (const value of recentModels) {
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: `最近 · ${leafName(value)}`, title: value });
    }
    options.push({ value: PICK_LOCAL_MODEL, label: '选择本地模型…' });
    return options;
  }, [draft?.baseManifest, loadedModelKeys, sceneModels, sceneLabelByModel, recentModels]);

  if (!draft) return null;

  const entries = allRolesMode
    ? draft.entries
    : draft.entries.filter(entry => (entry.owner ?? PUBLIC_ROLE) === role?.name);
  const totalMissing = draft.entries.filter(entry => !entry.description?.trim()).length;
  const setSource = (value: string, name = role?.name ?? '') => setSourceChoices(previous => new Map(previous).set(name, value));

  const switchMode = (next: 'edit' | 'collect') => {
    editor.setError('');
    setNotice('');
    if (next === 'edit') onDismissPreview();
    setMode(next);
  };

  const selectRole = (name: string) => {
    editor.setError('');
    setNotice('');
    setRoleChoice(name);
    setRenamingRole(undefined);
    if (name === ALL_ROLES) {
      onDismissPreview();
      setMode('edit');
    } else if (mode === 'collect') {
      onDismissPreview();
    }
  };

  const createPackage = (event: FormEvent) => {
    event.preventDefault();
    const name = newPackageName.trim();
    if (!name) { editor.setError('请填写动作包名称。'); return; }
    editor.update({ ...draft, name });
    setNewPackageName('');
    setEntered(true);
  };

  const renameRole = (event: FormEvent) => {
    event.preventDefault();
    if (!role || !role.name || renamingRole !== role.name) return;
    const name = roleRename.trim();
    if (!isValidRoleName(name)) { editor.setError('角色名无效：不能留空，不能包含 @、:、\\，也不能有首尾或连续的 /。'); return; }
    if (draft.roles.some(item => item.name !== role.name && item.name === name)) { editor.setError('已有同名角色，请换一个名字。'); return; }
    editor.update({
      ...draft,
      roles: draft.roles.map(item => item.name === role.name ? { ...item, name } : item),
      entries: draft.entries.map(entry => (entry.owner ?? PUBLIC_ROLE) === role.name ? { ...entry, owner: name } : entry),
    });
    setSource(sourceChoice, name);
    for (const entry of [...removed.current.values()]) {
      if ((entry.owner ?? PUBLIC_ROLE) === role.name) removed.current.set(JSON.stringify([name, entry.kind, entry.sourceKey]), { ...entry, owner: name });
    }
    setRoleChoice(name);
    setRenamingRole(undefined);
  };

  const addRole = (event: FormEvent) => {
    event.preventDefault();
    const name = newRole.trim();
    if (!isValidRoleName(name)) { editor.setError('角色名无效：不能留空，不能包含 @、:、\\，也不能有首尾或连续的 /。'); return; }
    if (draft.roles.some(item => item.name === name)) { editor.setError('已有同名角色，请换一个名字。'); return; }
    const nextRoles = [
      ...draft.roles.filter(item => item.name !== PUBLIC_ROLE),
      { name },
      ...draft.roles.filter(item => item.name === PUBLIC_ROLE),
    ];
    editor.update({ ...draft, roles: nextRoles });
    setRoleChoice(name);
    setNewRole('');
    setAddingRole(false);
    switchMode('edit');
  };

  const add = (items: readonly PackageResourceCandidate[]) => {
    if (!role) return false;
    setNotice('');
    const result = collectEntriesIntoRole(draft, role.name, items, removed.current);
    if (result.addedCount === 0 && result.skippedNames.length > 0) {
      const preview = result.skippedNames.slice(0, 3).join('、');
      editor.setError(`「${roleName}」里已经有同名项，未重复添加：${preview}${result.skippedNames.length > 3 ? ` 等 ${result.skippedNames.length} 项` : ''}。`);
      return false;
    }
    if (result.addedCount > 0) {
      editor.update(result.nextDraft);
      if (result.skippedNames.length > 0) {
        setNotice(formatSkippedNotice('已添加', result.addedCount, result.skippedNames));
      }
    }
    return true;
  };

  const remove = (ids: readonly string[]) => {
    const moving = new Set(ids);
    for (const entry of draft.entries) {
      if (moving.has(entry.id)) {
        removed.current.set(JSON.stringify([entry.owner ?? PUBLIC_ROLE, entry.kind, entry.sourceKey]), entry);
      }
    }
    const nextEntries = draft.entries.filter(entry => !moving.has(entry.id));
    const hasPublic = nextEntries.some(entry => !entry.owner);
    const hasNamed = draft.roles.some(item => item.name !== PUBLIC_ROLE);
    const nextRoles = !hasPublic && hasNamed ? draft.roles.filter(item => item.name !== PUBLIC_ROLE) : draft.roles;
    editor.update({ ...draft, roles: nextRoles, entries: nextEntries });
  };

  const moveToRole = (ids: readonly string[], targetRole: string) => {
    setNotice('');
    const targetLabel = roleDisplayLabel(targetRole);
    const result = moveEntriesToRole(draft, ids, targetRole);
    if (!result.movedIds.length && result.skippedNames.length > 0) {
      const preview = result.skippedNames.slice(0, 3).join('、');
      editor.setError(`「${targetLabel}」中已有同名项，无法移动：${preview}${result.skippedNames.length > 3 ? ` 等 ${result.skippedNames.length} 项` : ''}。`);
      return false;
    }
    if (result.movedIds.length > 0) {
      editor.update(result.nextDraft);
      if (result.skippedNames.length > 0) {
        setNotice(formatSkippedNotice(`已移至「${targetLabel}」`, result.movedIds.length, result.skippedNames));
      }
    }
    return true;
  };

  const autoCreate = (items: readonly PackageResourceCandidate[], modelPath?: string) => {
    setNotice('');
    const result = autoCreateRolesFromCandidates(draft, items, removed.current);
    if (result.error) {
      editor.setError(result.error);
      return;
    }
    editor.update(result.nextDraft);
    const sourceModel = modelPath ?? (sourceChoice && sourceChoice !== '__package__' ? sourceChoice : '');
    if (sourceModel) {
      setSourceChoices(previous => {
        const next = new Map(previous);
        for (const owner of result.createdOwners) next.set(owner, sourceModel);
        return next;
      });
    }
    if (result.skippedNames.length > 0) {
      setNotice(formatSkippedNotice('已按目录收录', result.addedCount, result.skippedNames));
    }
    setRoleChoice(result.firstRole);
    setMode('edit');
    onDismissPreview();
  };

  const chooseLocalModel = async (enterCollect = false) => {
    const selected = await editor.pickModel();
    if (!selected) return;
    setSource(selected.model);
    if (enterCollect) switchMode('collect');
  };

  const chooseModelSource = async (value: string, enterCollect = false) => {
    editor.setError('');
    setNotice('');
    if (value === PICK_LOCAL_MODEL) {
      await chooseLocalModel(enterCollect);
      return;
    }
    if (value === '__package__') {
      setSource(value);
      if (enterCollect) switchMode('collect');
      return;
    }
    const loaded = await editor.loadModel(value);
    if (!loaded) return;
    setSource(loaded.model);
    if (enterCollect) switchMode('collect');
  };

  const autoCreateFromModel = async () => {
    const selected = await editor.pickModel();
    if (!selected) return;
    autoCreate(selected.result.entries.map(entry => modelResourceCandidate(selected.model, entry)), selected.model);
  };

  const openCollect = () => {
    if (allRolesMode) return;
    if (sourceChoice) {
      switchMode('collect');
    } else {
      void chooseLocalModel(true);
    }
  };

  const executeRemoveRole = (targetName: string) => {
    const nextEntries = draft.entries.filter(entry => (entry.owner ?? PUBLIC_ROLE) !== targetName);
    const nextRoles = draft.roles.filter(item => item.name !== targetName);
    editor.update({ ...draft, roles: nextRoles, entries: nextEntries });
    setConfirmRemoveRole(null);
  };

  const showRoleForm = !draft.roles.length || addingRole;
  const roleForm = (
    <form
      className="package-workspace__role-form package-workspace__role-form--stacked"
      onSubmit={addRole}
      onKeyDown={event => {
        if (event.key === 'Escape' && addingRole) {
          event.preventDefault();
          event.stopPropagation();
          setAddingRole(false);
          setNewRole('');
          editor.setError('');
        }
      }}
    >
      <label>角色名<input value={newRole} placeholder="输入角色名" autoFocus={showRoleForm} disabled={busy} onChange={event => setNewRole(event.target.value)} /></label>
      <div className="package-workspace__role-form-actions">
        <button className="btn btn--primary" type="submit" disabled={busy || !newRole.trim()}>创建角色</button>
        {addingRole && draft.roles.length > 0 && (
          <button className="btn" type="button" disabled={busy} onClick={() => { setAddingRole(false); setNewRole(''); editor.setError(''); }}>取消</button>
        )}
      </div>
    </form>
  );

  const sourceControl = (
    <div className="package-workspace__source">
      <FormSelect
        aria-label="动作来源"
        value={sourceChoice}
        disabled={busy}
        options={sourceOptions}
        onChange={value => { void chooseModelSource(value); }}
      />
      <button className="btn" type="button" disabled={busy} onClick={() => void chooseLocalModel()}>
        {editor.modelLoading ? '读取中…' : sourceChoice === '__package__' ? '选择模型…' : '更换模型…'}
      </button>
      {sourceChoice !== '__package__' && candidates.length > 0 && (
        <button className="btn" type="button" disabled={busy} onClick={() => autoCreate(candidates)}>按目录建角色</button>
      )}
    </div>
  );

  const roleBindingControl = editor.project && role && role.name !== PUBLIC_ROLE && sceneModels.length > 0 ? (
    <RoleModelBindingPopover
      roleName={role.name}
      sceneModels={sceneModels}
      modelOwners={modelOwners}
      disabled={busy}
      onBindModelOwner={editor.bindModelOwner}
    />
  ) : null;

  const showWelcome = !entered && !draft.baseManifest && !draft.name.trim() && !draft.roles.length && !editor.canUndo && !editor.canRedo;
  const showAllRolesItem = draft.roles.length > 1 || (draft.roles.length === 1 && draft.entries.length > 0);

  return (
    <div className="package-workspace">
      {showWelcome ? (
        <section className="package-workspace__welcome">
          <h2>{(session?.packages?.length ?? session?.state.packages.length) ? '新建动作包' : '创建第一个动作包'}</h2>
          <p>整理角色的 Live2D 动作和表情，写好约 15 字的用途说明后，即可在同一角色的不同模型间复用，也可在场景编排和 AI 辅助中直接选用。</p>
          <form className="package-workspace__role-form" onSubmit={createPackage}>
            <label>动作包名称<input value={newPackageName} placeholder="例如：日常动作" autoFocus disabled={busy} onChange={event => setNewPackageName(event.target.value)} /></label>
            <button className="btn btn--primary" type="submit" disabled={busy || !newPackageName.trim()}>创建动作包</button>
          </form>
        </section>
      ) : (
        <div className="package-workspace__main">
          <aside className="package-workspace__roster" aria-label="包内角色">
            <div className="package-workspace__roster-header">
              <h3>包内角色{namedRoles.length > 0 && <span>{namedRoles.length}</span>}</h3>
              {draft.roles.length > 0 && (
                <button
                  className="btn"
                  type="button"
                  aria-expanded={addingRole}
                  disabled={busy}
                  onClick={() => { editor.setError(''); setAddingRole(value => !value); setRenamingRole(undefined); }}
                >
                  <IconPlus width={14} height={14} aria-hidden="true" />添加角色
                </button>
              )}
            </div>
            {showRoleForm && <div className="package-workspace__add-role">{roleForm}</div>}
            {draft.roles.length > 0 && (
              <>
                <nav aria-label="动作包角色">
                  {showAllRolesItem && (
                    <button
                      className="btn package-workspace__role-item package-workspace__role-item--all"
                      type="button"
                      aria-label="全部角色"
                      aria-pressed={allRolesMode}
                      title={totalMissing > 0 ? `全部角色（共 ${draft.entries.length} 项，其中 ${totalMissing} 项未写说明）` : `全部角色（共 ${draft.entries.length} 项）`}
                      disabled={busy}
                      onClick={() => selectRole(ALL_ROLES)}
                    >
                      <span className="package-workspace__role-name">全部角色</span>
                      <span className="package-workspace__role-count" aria-hidden="true">
                        {totalMissing > 0 && <i className="package-workspace__missing-dot" />}
                        {draft.entries.length}
                      </span>
                    </button>
                  )}
                  {namedRoles.map(item => {
                    const count = roleCounts.get(item.name) ?? 0;
                    const missing = roleMissingCounts.get(item.name) ?? 0;
                    return (
                      <button
                        className="btn package-workspace__role-item"
                        type="button"
                        key={item.name}
                        aria-label={item.name}
                        aria-pressed={!allRolesMode && item.name === role?.name}
                        title={missing > 0 ? `${item.name}（${count} 项，其中 ${missing} 项未写说明）` : `${item.name}（${count} 项）`}
                        disabled={busy}
                        onClick={() => selectRole(item.name)}
                      >
                        <span className="package-workspace__role-name">{item.name}</span>
                        <span className="package-workspace__role-count" aria-hidden="true">
                          {missing > 0 && <i className="package-workspace__missing-dot" />}
                          {count}
                        </span>
                      </button>
                    );
                  })}
                  {publicRole && (
                    <button
                      className="btn package-workspace__role-item package-workspace__role-item--public"
                      type="button"
                      key="__public__"
                      aria-label={roleDisplayLabel(PUBLIC_ROLE)}
                      aria-pressed={!allRolesMode && role?.name === PUBLIC_ROLE}
                      title={
                        (roleMissingCounts.get(PUBLIC_ROLE) ?? 0) > 0
                          ? `公共（不限角色）（${roleCounts.get(PUBLIC_ROLE) ?? 0} 项，其中 ${roleMissingCounts.get(PUBLIC_ROLE) ?? 0} 项未写说明）`
                          : `公共（不限角色）（${roleCounts.get(PUBLIC_ROLE) ?? 0} 项）`
                      }
                      disabled={busy}
                      onClick={() => selectRole(PUBLIC_ROLE)}
                    >
                      <span className="package-workspace__role-name">{roleDisplayLabel(PUBLIC_ROLE)}</span>
                      <span className="package-workspace__role-count" aria-hidden="true">
                        {(roleMissingCounts.get(PUBLIC_ROLE) ?? 0) > 0 && <i className="package-workspace__missing-dot" />}
                        {roleCounts.get(PUBLIC_ROLE) ?? 0}
                      </span>
                    </button>
                  )}
                </nav>
                {renamingRole !== undefined && role && renamingRole === role.name && role.name !== PUBLIC_ROLE && (
                  <div className="package-workspace__rename-role">
                    <form
                      className="package-workspace__role-form package-workspace__role-form--stacked"
                      onSubmit={renameRole}
                      onKeyDown={event => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          setRenamingRole(undefined);
                          editor.setError('');
                        }
                      }}
                    >
                      <label>新角色名<input autoFocus value={roleRename} disabled={busy} onChange={event => setRoleRename(event.target.value)} /></label>
                      <div className="package-workspace__role-form-actions">
                        <button className="btn btn--primary" type="submit" disabled={busy || !roleRename.trim()}>确定</button>
                        <button className="btn" type="button" disabled={busy} onClick={() => { setRenamingRole(undefined); editor.setError(''); }}>取消</button>
                      </div>
                    </form>
                  </div>
                )}
                <div className="package-workspace__roster-actions">
                  <button
                    className="btn"
                    type="button"
                    disabled={busy || !role || role.name === PUBLIC_ROLE}
                    aria-expanded={renamingRole !== undefined && renamingRole === role?.name}
                    onClick={() => {
                      if (role && role.name !== PUBLIC_ROLE) {
                        editor.setError('');
                        setRoleRename(role.name);
                        setRenamingRole(role.name);
                        setAddingRole(false);
                      }
                    }}
                  >
                    重命名角色
                  </button>
                  <button
                    className="btn package-workspace__remove-role"
                    type="button"
                    disabled={busy || !role}
                    onClick={() => {
                      if (!role) return;
                      const count = draft.entries.filter(entry => (entry.owner ?? PUBLIC_ROLE) === role.name).length;
                      if (count > 0) {
                        setConfirmRemoveRole({ name: role.name, count });
                        return;
                      }
                      executeRemoveRole(role.name);
                    }}
                  >
                    移除角色
                  </button>
                </div>
              </>
            )}
          </aside>

          <div className="package-workspace__stage">
            {notice && (
              <div className="package-workspace__notice" role="status">
                <span>{notice}</span>
                <button className="btn btn--icon" type="button" aria-label="关闭提示" onClick={() => setNotice('')}>
                  <IconX width={13} height={13} aria-hidden="true" />
                </button>
              </div>
            )}
            {!role && !allRolesMode ? (
              <section className="package-workspace__empty-stage">
                <h3>先添加角色</h3>
                <p>在左侧输入角色名创建角色，或直接选择一个模型按目录自动建立角色。</p>
                <div className="package-workspace__empty-actions">
                  <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void autoCreateFromModel()}>
                    {editor.modelLoading ? '正在读取模型…' : '从模型按目录建角色…'}
                  </button>
                </div>
                {sceneModels.length > 0 && (
                  <div className="package-workspace__scene-picks">
                    <span>或直接从当前场景模型按目录建角色：</span>
                    <div className="package-workspace__scene-chips">
                      {sceneModels.map(item => (
                        <button
                          key={item.model}
                          type="button"
                          className="btn"
                          disabled={busy}
                          title={item.model}
                          onClick={() => {
                            void editor.loadModel(item.model).then(loaded => {
                              if (loaded) {
                                autoCreate(loaded.result.entries.map(entry => modelResourceCandidate(loaded.model, entry)), loaded.model);
                              }
                            });
                          }}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            ) : mode === 'collect' && role ? (
              <>
                <header className="package-workspace__collect-bar">
                  <div>
                    <h3>为「{roleName}」添加动作和表情</h3>
                    {entries.length > 0 && <span>已收录 {entries.length} 项</span>}
                  </div>
                  <button className="btn btn--primary" type="button" disabled={busy} onClick={() => switchMode('edit')}>
                    <IconCheck width={14} height={14} aria-hidden="true" />
                    {entries.length > 0 ? '完成添加' : '返回'}
                  </button>
                </header>
                {!sourceChoice ? (
                  <section className="package-workspace__empty-stage">
                    <h3>选择来源模型</h3>
                    <p>选择 Live2D 模型后，即可筛选并将动作和表情添加到「{roleName}」。</p>
                    <div className="package-workspace__empty-actions">
                      <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void chooseLocalModel()}>
                        {editor.modelLoading ? '正在读取模型…' : '选择模型…'}
                      </button>
                    </div>
                    {sceneModels.length > 0 && (
                      <div className="package-workspace__scene-picks">
                        <span>当前场景模型：</span>
                        <div className="package-workspace__scene-chips">
                          {sceneModels.map(item => (
                            <button
                              key={item.model}
                              type="button"
                              className="btn"
                              disabled={busy}
                              title={item.model}
                              onClick={() => void chooseModelSource(item.model)}
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                ) : (
                  <div className={`package-workspace__collect-body${collectPreview ? ' package-workspace__collect-body--with-preview' : ''}`}>
                    <div className="package-workspace__collect-main">
                      {sourceChoice !== '__package__' && models.get(sourceChoice)?.diagnostics.length ? (
                        <p className="package-workspace__diagnostics" role="status">
                          这个模型有 {models.get(sourceChoice)!.diagnostics.length} 处动作记录无法读取，保存时会再检查选中的文件。
                        </p>
                      ) : null}
                      <PerformancePackageTransfer
                        key={`${role.name}:${sourceChoice}`}
                        candidates={candidates}
                        entries={entries}
                        roleName={roleName}
                        otherOwners={otherOwners}
                        sourceControl={sourceControl}
                        disabled={busy}
                        onAdd={add}
                        onRemove={remove}
                        onPreview={onPreview}
                        resolvePreview={entry => previewBySource.get(packageSelectionIdentity(entry.source))}
                      />
                    </div>
                    {collectPreview && (
                      <aside className="package-workspace__collect-preview">
                        <button
                          className="btn btn--icon package-workspace__collect-preview-close"
                          type="button"
                          aria-label="收起预览"
                          onClick={onDismissPreview}
                        >
                          <IconX width={16} height={16} aria-hidden="true" />
                        </button>
                        <PerformanceResourcePreview
                          item={collectPreview.item}
                          playbackId={collectPreview.playbackId}
                          modelOptions={modelOptions}
                          actor={previewActor}
                          fallbackModel={fallbackPreviewModel}
                          onActorChange={onPreviewActorChange}
                          onClose={onDismissPreview}
                        />
                      </aside>
                    )}
                  </div>
                )}
              </>
            ) : !entries.length ? (
              <section className="package-workspace__empty-stage">
                <div className="package-workspace__empty-head">
                  <h3>「{roleName}」还没有动作或表情</h3>
                  {roleBindingControl}
                </div>
                <p>从 Live2D 模型挑选动作和表情加入此角色，随后即可统一编写用途说明并在任意模型上预览复用效果。</p>
                <div className="package-workspace__empty-actions">
                  <button
                    className="btn btn--primary"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (loadedModelKeys.length) {
                        if (!sourceChoice || sourceChoice === '__package__') setSource(loadedModelKeys[0]);
                        switchMode('collect');
                      } else {
                        void chooseLocalModel(true);
                      }
                    }}
                  >
                    {editor.modelLoading ? '正在读取模型…' : loadedModelKeys.length ? '从模型添加' : '选择模型并添加…'}
                  </button>
                  {loadedModelKeys.length > 0 && (
                    <button className="btn" type="button" disabled={busy} onClick={() => void chooseLocalModel(true)}>
                      选择其他模型…
                    </button>
                  )}
                  {draft.baseManifest && savedCandidates.length > 0 && (
                    <button
                      className="btn"
                      type="button"
                      disabled={busy}
                      onClick={() => { setSource('__package__'); switchMode('collect'); }}
                    >
                      从当前动作包复用
                    </button>
                  )}
                </div>
                {sceneModels.length > 0 && (
                  <div className="package-workspace__scene-picks">
                    <span>从当前场景模型快速添加：</span>
                    <div className="package-workspace__scene-chips">
                      {sceneModels.map(item => (
                        <button
                          key={item.model}
                          type="button"
                          className="btn"
                          disabled={busy}
                          title={item.model}
                          onClick={() => void chooseModelSource(item.model, true)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            ) : (
              <PerformanceRoleEditor
                key={activeRoleKey}
                entries={entries}
                roleName={roleName}
                currentRole={activeRoleKey}
                allRolesMode={allRolesMode}
                roles={draft.roles}
                disabled={busy}
                modelOptions={modelOptions}
                previewActor={previewActor}
                fallbackPreviewModel={fallbackPreviewModel}
                initialEntryId={initialEntryId}
                headerExtra={roleBindingControl}
                onPreviewActorChange={onPreviewActorChange}
                onOpenCollect={allRolesMode ? undefined : openCollect}
                onRemove={remove}
                onMoveToRole={moveToRole}
                onDescription={(id, description) => editor.update({
                  ...draft,
                  entries: draft.entries.map(entry => entry.id === id ? { ...entry, description } : entry),
                }, `description:${id}`)}
                onBatchDescription={(ids, description) => {
                  const target = new Set(ids);
                  editor.update({
                    ...draft,
                    entries: draft.entries.map(entry => target.has(entry.id) ? { ...entry, description } : entry),
                  });
                }}
                resolvePreview={entry => previewBySource.get(packageSelectionIdentity(entry.source))}
                resolveRuntimeFamily={entry => runtimeFamilyBySource.get(packageSelectionIdentity(entry.source))}
              />
            )}
          </div>
        </div>
      )}

      {confirmRemoveRole && (
        <InAppConfirmDialog
          title={`移除角色「${roleDisplayLabel(confirmRemoveRole.name)}」？`}
          description={`将一并从当前动作包草稿移除里面的 ${confirmRemoveRole.count} 个动作或表情，保存后生效（可撤销）。`}
          confirmLabel="确定移除"
          danger
          busy={busy}
          onConfirm={() => executeRemoveRole(confirmRemoveRole.name)}
          onCancel={() => setConfirmRemoveRole(null)}
        />
      )}
    </div>
  );
}
