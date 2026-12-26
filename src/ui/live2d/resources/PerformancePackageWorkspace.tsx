import { useMemo, useRef, useState, type FormEvent } from 'react';
import { packagePath, type PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import { FormSelect } from '../../FormSelect';
import { IconCheck, IconPlus } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { modelResourceCandidate, savedResourceCandidate, packageSelectionIdentity, type PackageResourceCandidate } from '../performancePackageSelection';
import type { PerformancePackageEditor } from './usePerformancePackageEditor';
import { PerformancePackageTransfer } from './PerformancePackageTransfer';
import { PerformanceRoleEditor } from './PerformanceRoleEditor';
import '../performancePackageWorkspace.css';

function validRole(name: string) {
  try { packagePath(name); return !/[@:]/.test(name); } catch { return false; }
}

function automaticRoleName(sourceKey: string) {
  return sourceKey.split('/').at(-2) ?? '通用';
}

export function PerformancePackageWorkspace({
  editor,
  modelOptions,
  previewActor,
  onPreviewActorChange,
  onPreview,
  onDismissPreview,
}: {
  editor: PerformancePackageEditor;
  modelOptions: readonly { value: string; label: string }[];
  previewActor: string;
  onPreviewActorChange: (model: string) => void;
  onPreview: (item: PerformanceItem) => void;
  onDismissPreview: () => void;
}) {
  const { current: draft, busy, models, session } = editor;
  const [entered, setEntered] = useState(() => Boolean(draft?.baseManifest || draft?.name.trim() || draft?.roles.length || editor.canRedo));
  const [mode, setMode] = useState<'edit' | 'collect'>('edit');
  const [newPackageName, setNewPackageName] = useState('');
  const [roleChoice, setRoleChoice] = useState<string>();
  const [newRole, setNewRole] = useState('');
  const [addingRole, setAddingRole] = useState(false);
  const [renamingRole, setRenamingRole] = useState<string>();
  const [roleRename, setRoleRename] = useState('');
  const [sourceChoices, setSourceChoices] = useState<ReadonlyMap<string, string>>(new Map());
  const removed = useRef(new Map<string, PerformancePackageDraftEntry>());

  const role = draft?.roles.find(item => item.name === roleChoice) ?? draft?.roles[0];
  const roleName = role?.name || '通用';
  const loadedModelKeys = useMemo(() => [...models.keys()], [models]);
  const defaultSource = loadedModelKeys[0] ?? (draft?.baseManifest ? '__package__' : '');
  const sourceChoice = sourceChoices.get(role?.name ?? '') ?? defaultSource;

  const savedCandidates = useMemo(() => {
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

  const roleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of draft?.entries ?? []) counts.set(entry.owner ?? '', (counts.get(entry.owner ?? '') ?? 0) + 1);
    return counts;
  }, [draft?.entries]);

  const roleMissingCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of draft?.entries ?? []) {
      if (!entry.description?.trim()) counts.set(entry.owner ?? '', (counts.get(entry.owner ?? '') ?? 0) + 1);
    }
    return counts;
  }, [draft?.entries]);

  const otherOwners = useMemo(() => {
    const map = new Map<string, string[]>();
    const currentOwner = role?.name ?? '';
    for (const entry of draft?.entries ?? []) {
      const owner = entry.owner ?? '';
      if (owner === currentOwner) continue;
      const key = JSON.stringify([entry.kind, entry.sourceKey]);
      const label = owner || '通用';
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

  if (!draft) return null;

  const entries = draft.entries.filter(entry => (entry.owner ?? '') === role?.name);
  const totalMissing = draft.entries.filter(entry => !entry.description?.trim()).length;
  const setSource = (value: string, name = role?.name ?? '') => setSourceChoices(previous => new Map(previous).set(name, value));

  const switchMode = (next: 'edit' | 'collect') => {
    editor.setError('');
    if (next === 'edit') onDismissPreview();
    setMode(next);
  };

  const selectRole = (name: string) => {
    editor.setError('');
    setRoleChoice(name);
    setRenamingRole(undefined);
    if (mode === 'collect') onDismissPreview();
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
    if (!role || renamingRole !== role.name) return;
    const name = roleRename.trim();
    if (!validRole(name)) { editor.setError('角色名无效：不能留空，不能包含 @、:、\\，也不能有首尾或连续的 /。'); return; }
    if (draft.roles.some(item => item.name !== role.name && item.name === name)) { editor.setError('已有同名角色，请换一个名字。'); return; }
    editor.update({
      ...draft,
      roles: draft.roles.map(item => item.name === role.name ? { ...item, name } : item),
      entries: draft.entries.map(entry => (entry.owner ?? '') === role.name ? { ...entry, owner: name } : entry),
    });
    setSource(sourceChoice, name);
    for (const entry of [...removed.current.values()]) {
      if ((entry.owner ?? '') === role.name) removed.current.set(JSON.stringify([name, entry.kind, entry.sourceKey]), { ...entry, owner: name });
    }
    setRoleChoice(name);
    setRenamingRole(undefined);
  };

  const addRole = (event: FormEvent) => {
    event.preventDefault();
    const name = newRole.trim();
    if (!validRole(name)) { editor.setError('角色名无效：不能留空，不能包含 @、:、\\，也不能有首尾或连续的 /。'); return; }
    if (draft.roles.some(item => item.name === name)) { editor.setError('已有同名角色，请换一个名字。'); return; }
    editor.update({ ...draft, roles: [...draft.roles, { name }] });
    setRoleChoice(name);
    setNewRole('');
    setAddingRole(false);
    switchMode('edit');
  };

  const add = (items: readonly PackageResourceCandidate[]) => {
    if (!role) return false;
    const entryIds = new Set(draft.entries.map(entry => entry.id));
    const identities = new Set(entries.map(entry => packageSelectionIdentity(entry.source)));
    const names = new Set(entries.map(entry => JSON.stringify([entry.kind, leafName(entry.sourceKey)])));
    const additions: PerformancePackageDraftEntry[] = [];
    for (const item of items) {
      if (identities.has(item.id)) continue;
      const name = JSON.stringify([item.kind, item.name]);
      if (names.has(name)) {
        editor.setError(`「${roleName}」里已经有同名${item.kind === 'motion' ? '动作' : '表情'}「${item.name}」，请单独挑选，本次批量添加已取消。`);
        return false;
      }
      names.add(name);
      identities.add(item.id);
      const previous = removed.current.get(JSON.stringify([role.name, item.kind, item.sourceKey]));
      const id = previous && !entryIds.has(previous.id) ? previous.id : `resource.${crypto.randomUUID()}`;
      entryIds.add(id);
      additions.push({ id, kind: item.kind, sourceKey: item.sourceKey, owner: role.name || undefined, description: previous?.description ?? item.description, source: item.source });
    }
    if (additions.length) {
      editor.update({ ...draft, entries: [...draft.entries, ...additions] });
    }
    return true;
  };

  const remove = (ids: readonly string[]) => {
    const moving = new Set(ids);
    for (const entry of entries) if (moving.has(entry.id)) removed.current.set(JSON.stringify([role?.name, entry.kind, entry.sourceKey]), entry);
    editor.update({ ...draft, entries: draft.entries.filter(entry => !moving.has(entry.id)) });
  };

  const moveToRole = (ids: readonly string[], targetRole: string) => {
    const moving = new Set(ids);
    const targetLabel = targetRole || '通用';
    const targetNames = new Set(
      draft.entries
        .filter(entry => (entry.owner ?? '') === targetRole && !moving.has(entry.id))
        .map(entry => JSON.stringify([entry.kind, leafName(entry.sourceKey)])),
    );
    for (const entry of draft.entries) {
      if (!moving.has(entry.id)) continue;
      const name = leafName(entry.sourceKey);
      const key = JSON.stringify([entry.kind, name]);
      if (targetNames.has(key)) {
        editor.setError(`「${targetLabel}」中已有同名${entry.kind === 'motion' ? '动作' : '表情'}「${name}」，无法移动。`);
        return false;
      }
      targetNames.add(key);
    }
    editor.update({
      ...draft,
      entries: draft.entries.map(entry => moving.has(entry.id) ? { ...entry, owner: targetRole || undefined } : entry),
    });
    return true;
  };

  const autoCreate = (items: readonly PackageResourceCandidate[], modelPath?: string) => {
    if (!items.length) { editor.setError('这个模型里没有可用的动作或表情，请换一个模型。'); return; }
    const roles = new Map<string, PerformancePackageRole>(draft.roles.map(item => [item.name, item]));
    const entryIds = new Set(draft.entries.map(entry => entry.id));
    const identities = new Set(draft.entries.map(entry => JSON.stringify([entry.owner, entry.kind, entry.sourceKey])));
    const names = new Set(draft.entries.map(entry => JSON.stringify([entry.owner, entry.kind, leafName(entry.sourceKey)])));
    const additions: PerformancePackageDraftEntry[] = [];
    const createdOwners = new Set<string>();
    let first = '';
    for (const item of items) {
      const owner = automaticRoleName(item.sourceKey);
      if (!validRole(owner)) { editor.setError(`目录名「${owner}」不能用作角色名，请手动建角色再挑选动作。`); return; }
      first ||= owner;
      createdOwners.add(owner);
      const identity = JSON.stringify([owner, item.kind, item.sourceKey]);
      if (identities.has(identity)) continue;
      const name = JSON.stringify([owner, item.kind, item.name]);
      if (names.has(name)) { editor.setError(`「${owner}/」下有重名的${item.kind === 'motion' ? '动作' : '表情'}「${item.name}」，请手动挑选，本次未作改动。`); return; }
      roles.set(owner, roles.get(owner) ?? { name: owner });
      identities.add(identity);
      names.add(name);
      const previous = removed.current.get(identity);
      const id = previous && !entryIds.has(previous.id) ? previous.id : `resource.${crypto.randomUUID()}`;
      entryIds.add(id);
      additions.push({ id, kind: item.kind, sourceKey: item.sourceKey, owner, description: previous?.description ?? item.description, source: item.source });
    }
    editor.update({ ...draft, name: draft.name || 'Live2D 动作包', roles: [...roles.values()], entries: [...draft.entries, ...additions] });
    const sourceModel = modelPath ?? (sourceChoice && sourceChoice !== '__package__' ? sourceChoice : '');
    if (sourceModel) {
      setSourceChoices(previous => {
        const next = new Map(previous);
        for (const owner of createdOwners) next.set(owner, sourceModel);
        return next;
      });
    }
    setRoleChoice(first);
    switchMode('edit');
  };

  const chooseModel = async (enterCollect = false) => {
    const selected = await editor.pickModel();
    if (!selected) return;
    setSource(selected.model);
    if (enterCollect) switchMode('collect');
  };

  const autoCreateFromModel = async () => {
    const selected = await editor.pickModel();
    if (!selected) return;
    autoCreate(selected.result.entries.map(entry => modelResourceCandidate(selected.model, entry)), selected.model);
  };

  const openCollect = () => {
    if (sourceChoice) {
      switchMode('collect');
    } else {
      void chooseModel(true);
    }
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
        options={[
          ...(draft.baseManifest ? [{ value: '__package__', label: '当前动作包内' }] : []),
          ...loadedModelKeys.map(value => ({ value, label: leafName(value), title: value })),
        ]}
        onChange={value => { editor.setError(''); setSource(value); }}
      />
      <button className="btn" type="button" disabled={busy} onClick={() => void chooseModel()}>
        {editor.modelLoading ? '读取中…' : sourceChoice === '__package__' ? '选择模型…' : '更换模型…'}
      </button>
      {sourceChoice !== '__package__' && candidates.length > 0 && (
        <button className="btn" type="button" disabled={busy} onClick={() => autoCreate(candidates)}>按目录建角色</button>
      )}
    </div>
  );

  const packageSummary = !draft.roles.length
    ? ''
    : !draft.entries.length
      ? `${draft.roles.length} 个角色`
      : `${draft.roles.length} 个角色 · 共 ${draft.entries.length} 项${totalMissing > 0 ? ` · ${totalMissing} 项未写说明` : ' · 说明已齐'}`;

  const showWelcome = !entered && !draft.baseManifest && !draft.name.trim() && !draft.roles.length;

  return (
    <div className="package-workspace">
      {showWelcome ? (
        <section className="package-workspace__welcome">
          <h2>{session?.state.packages.length ? '新建动作包' : '创建第一个动作包'}</h2>
          <p>整理角色的 Live2D 动作和表情，写好用途说明后即可在场景编排和 AI 辅助中直接选用。</p>
          <form className="package-workspace__role-form" onSubmit={createPackage}>
            <label>动作包名称<input value={newPackageName} placeholder="例如：日常动作" autoFocus disabled={busy} onChange={event => setNewPackageName(event.target.value)} /></label>
            <button className="btn btn--primary" type="submit" disabled={busy || !newPackageName.trim()}>创建动作包</button>
          </form>
        </section>
      ) : (
        <>
          <div className="package-workspace__package-bar">
            <label>动作包名称<input aria-label="动作包名称" value={draft.name} placeholder="给动作包起个名字" disabled={busy} onChange={event => editor.update({ ...draft, name: event.target.value }, 'package-name')} /></label>
            {packageSummary && <span className="package-workspace__summary">{packageSummary}</span>}
          </div>
          <div className="package-workspace__main">
            <aside className="package-workspace__roster" aria-label="包内角色">
              <div className="package-workspace__roster-header">
                <h3>包内角色{draft.roles.length > 0 && <span>{draft.roles.length}</span>}</h3>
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
                    {draft.roles.map(item => {
                      const count = roleCounts.get(item.name) ?? 0;
                      const missing = roleMissingCounts.get(item.name) ?? 0;
                      return (
                        <button
                          className="btn package-workspace__role-item"
                          type="button"
                          key={item.name}
                          aria-label={item.name || '通用'}
                          aria-pressed={item.name === role?.name}
                          title={missing > 0 ? `${item.name || '通用'}（${count} 项，其中 ${missing} 项未写说明）` : `${item.name || '通用'}（${count} 项）`}
                          disabled={busy}
                          onClick={() => selectRole(item.name)}
                        >
                          <span className="package-workspace__role-name">{item.name || '通用'}</span>
                          <span className="package-workspace__role-count" aria-hidden="true">
                            {missing > 0 && <i className="package-workspace__missing-dot" />}
                            {count}
                          </span>
                        </button>
                      );
                    })}
                  </nav>
                  {renamingRole !== undefined && renamingRole === role?.name && (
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
                      disabled={busy || !role}
                      aria-expanded={renamingRole !== undefined && renamingRole === role?.name}
                      onClick={() => {
                        if (role) {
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
                        if (entries.length && !window.confirm(`确定移除角色「${roleName}」以及里面的 ${entries.length} 个动作/表情吗？保存后生效。`)) return;
                        editor.update({
                          ...draft,
                          roles: draft.roles.filter(item => item.name !== role.name),
                          entries: draft.entries.filter(entry => (entry.owner ?? '') !== role.name),
                        });
                      }}
                    >
                      移除角色
                    </button>
                  </div>
                </>
              )}
            </aside>

            <div className="package-workspace__stage">
              {!role ? (
                <section className="package-workspace__empty-stage">
                  <h3>先添加角色</h3>
                  <p>在左侧输入角色名创建角色，或直接选择一个模型按目录自动建立角色。</p>
                  <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void autoCreateFromModel()}>
                    {editor.modelLoading ? '正在读取模型…' : '从模型按目录建角色…'}
                  </button>
                </section>
              ) : mode === 'collect' ? (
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
                      <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void chooseModel()}>
                        {editor.modelLoading ? '正在读取模型…' : '选择模型…'}
                      </button>
                    </section>
                  ) : (
                    <>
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
                    </>
                  )}
                </>
              ) : !entries.length ? (
                <section className="package-workspace__empty-stage">
                  <h3>「{roleName}」还没有动作或表情</h3>
                  <p>从 Live2D 模型挑选动作和表情加入此角色，随后即可统一编写说明并预览效果。</p>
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
                          void chooseModel(true);
                        }
                      }}
                    >
                      {editor.modelLoading ? '正在读取模型…' : loadedModelKeys.length ? '从模型添加' : '选择模型并添加…'}
                    </button>
                    {loadedModelKeys.length > 0 && (
                      <button className="btn" type="button" disabled={busy} onClick={() => void chooseModel(true)}>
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
                </section>
              ) : (
                <PerformanceRoleEditor
                  key={role.name}
                  entries={entries}
                  roleName={roleName}
                  currentRole={role.name}
                  roles={draft.roles}
                  disabled={busy}
                  modelOptions={modelOptions}
                  previewActor={previewActor}
                  onPreviewActorChange={onPreviewActorChange}
                  onOpenCollect={openCollect}
                  onRemove={remove}
                  onMoveToRole={moveToRole}
                  onDescription={(id, description) => editor.update({
                    ...draft,
                    entries: draft.entries.map(entry => entry.id === id ? { ...entry, description } : entry),
                  }, `description:${id}`)}
                  resolvePreview={entry => previewBySource.get(packageSelectionIdentity(entry.source))}
                />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
