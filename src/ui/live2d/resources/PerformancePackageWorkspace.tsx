import { useMemo, useRef, useState, type FormEvent } from 'react';
import { packagePath, type PerformancePackageRole } from '../../../services/live2d/PerformancePackage';
import type { PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';
import { FormSelect } from '../../FormSelect';
import { IconPlus } from '../../icons';
import { leafName, type PerformanceItem } from '../performanceBrowserModel';
import { modelResourceCandidate, savedResourceCandidate, packageSelectionIdentity, type PackageResourceCandidate } from '../performancePackageSelection';
import type { PerformancePackageEditor } from './usePerformancePackageEditor';
import { PerformancePackageTransfer } from './PerformancePackageTransfer';
import '../performancePackageWorkspace.css';

function validRole(name: string) {
  try { packagePath(name); return !/[@:]/.test(name); } catch { return false; }
}

function automaticRoleName(sourceKey: string) {
  return sourceKey.split('/').at(-2) ?? '通用';
}

export function PerformancePackageWorkspace({ editor, onPreview }: {
  editor: PerformancePackageEditor;
  onPreview: (item: PerformanceItem) => void;
}) {
  const { current: draft, busy, models, session } = editor;
  const [roleChoice, setRoleChoice] = useState<string>();
  const [newRole, setNewRole] = useState('');
  const [addingRole, setAddingRole] = useState(false);
  const [renamingRole, setRenamingRole] = useState<string>();
  const [roleRename, setRoleRename] = useState('');
  const [sourceChoices, setSourceChoices] = useState<ReadonlyMap<string, string>>(new Map());
  const removed = useRef(new Map<string, PerformancePackageDraftEntry>());
  const role = draft?.roles.find(item => item.name === roleChoice) ?? draft?.roles[0];
  const roleName = role?.name || '通用';
  const sourceChoice = sourceChoices.get(role?.name ?? '') ?? (draft?.baseManifest ? '__package__' : [...models.keys()][0] ?? '');
  const savedCandidates = useMemo(() => {
    const manifest = session?.manifests.find(item => item.template.id === draft?.id);
    const reference = session?.state.packages.find(item => item.id === draft?.id)?.manifest;
    if (!manifest || !reference) return [];
    const root = reference.slice(0, reference.lastIndexOf('/'));
    return (manifest.performanceResources?.entries ?? []).map(entry => savedResourceCandidate(entry, manifest.template.id, root));
  }, [session, draft?.id]);
  const modelCandidates = useMemo(() => new Map([...models].map(([model, result]) => [model, result.entries.map(entry => modelResourceCandidate(model, entry))])), [models]);
  const roleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of draft?.entries ?? []) counts.set(entry.owner ?? '', (counts.get(entry.owner ?? '') ?? 0) + 1);
    return counts;
  }, [draft?.entries]);
  const candidates = sourceChoice === '__package__' ? savedCandidates : modelCandidates.get(sourceChoice) ?? [];
  const previewBySource = useMemo(() => new Map([...savedCandidates, ...[...modelCandidates.values()].flat()].map(item => [item.id, item.preview])), [savedCandidates, modelCandidates]);
  if (!draft) return null;
  const entries = draft.entries.filter(entry => (entry.owner ?? '') === role?.name);
  const setSource = (value: string, name = role?.name ?? '') => setSourceChoices(previous => new Map(previous).set(name, value));
  const renameRole = (event: FormEvent) => {
    event.preventDefault();
    if (!role || renamingRole !== role.name) return;
    const name = roleRename.trim();
    if (!validRole(name)) { editor.setError('请输入角色名；名称不能包含 @、: 或空的路径段。'); return; }
    if (draft.roles.some(item => item.name !== role.name && item.name === name)) { editor.setError('动作包中已有同名角色，请使用其他名称。'); return; }
    editor.update({ ...draft,
      roles: draft.roles.map(item => item.name === role.name ? { ...item, name } : item),
      entries: draft.entries.map(entry => (entry.owner ?? '') === role.name ? { ...entry, owner: name } : entry),
    });
    setSource(sourceChoice, name);
    for (const entry of [...removed.current.values()]) {
      if ((entry.owner ?? '') === role.name) removed.current.set(JSON.stringify([name, entry.kind, entry.sourceKey]), { ...entry, owner: name });
    }
    setRoleChoice(name); setRenamingRole(undefined);
  };
  const addRole = (event: FormEvent) => {
    event.preventDefault();
    const name = newRole.trim();
    if (!validRole(name)) { editor.setError('请输入角色名；名称不能包含 @、: 或空的路径段。'); return; }
    if (draft.roles.some(item => item.name === name)) { editor.setError('动作包中已有同名角色，请使用其他名称。'); return; }
    editor.update({ ...draft, name: draft.name || `${name}动作包`, roles: [...draft.roles, { name }] });
    setRoleChoice(name); setNewRole(''); setAddingRole(false);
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
      if (names.has(name)) { editor.setError(`${roleName}已有同名${item.kind === 'motion' ? '动作' : '表情'}「${item.name}」。请单独挑选；本次批量选择未加入。`); return false; }
      names.add(name); identities.add(item.id);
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
  const autoCreate = (items: readonly PackageResourceCandidate[]) => {
    if (!items.length) { editor.setError('这个来源没有动作或表情，请选择其他模型。'); return; }
    const roles = new Map<string, PerformancePackageRole>(draft.roles.map(item => [item.name, item]));
    const entryIds = new Set(draft.entries.map(entry => entry.id));
    const identities = new Set(draft.entries.map(entry => JSON.stringify([entry.owner, entry.kind, entry.sourceKey])));
    const names = new Set(draft.entries.map(entry => JSON.stringify([entry.owner, entry.kind, leafName(entry.sourceKey)])));
    const additions: PerformancePackageDraftEntry[] = [];
    let first = '';
    for (const item of items) {
      const owner = automaticRoleName(item.sourceKey);
      if (!validRole(owner)) { editor.setError(`前缀「${owner}」不能作为角色名，请手动创建角色并选择资源。`); return; }
      first ||= owner;
      const identity = JSON.stringify([owner, item.kind, item.sourceKey]);
      if (identities.has(identity)) continue;
      const name = JSON.stringify([owner, item.kind, item.name]);
      if (names.has(name)) { editor.setError(`${owner}/ 下有同名资源「${item.name}」，请手动选择要收录的动作；本次自动创建未修改动作包。`); return; }
      roles.set(owner, roles.get(owner) ?? { name: owner });
      identities.add(identity); names.add(name);
      const previous = removed.current.get(identity);
      const id = previous && !entryIds.has(previous.id) ? previous.id : `resource.${crypto.randomUUID()}`;
      entryIds.add(id);
      additions.push({ id, kind: item.kind, sourceKey: item.sourceKey, owner, description: previous?.description ?? item.description, source: item.source });
    }
    editor.update({ ...draft, name: draft.name || 'Live2D 动作包', roles: [...roles.values()], entries: [...draft.entries, ...additions] });
    setRoleChoice(first);
  };
  const chooseModel = async (automatic = false) => {
    const selected = await editor.pickModel();
    if (!selected) return;
    if (automatic) {
      autoCreate(selected.result.entries.map(entry => modelResourceCandidate(selected.model, entry)));
      // Each automatically created character starts on this chosen source.
      setSourceChoices(previous => {
        const next = new Map(previous);
        for (const resource of selected.result.entries) next.set(automaticRoleName(resource.identity.key), selected.model);
        return next;
      });
    } else setSource(selected.model);
  };
  const roleForm = <form className="package-workspace__role-form" onSubmit={addRole}>
    <label>角色名称<input value={newRole} placeholder="输入角色名称" autoFocus={addingRole} disabled={busy} onChange={event => setNewRole(event.target.value)} /></label>
    <button className="btn btn--primary" type="submit" disabled={busy || !newRole.trim()}>创建角色</button>
    {addingRole && <button className="btn" type="button" disabled={busy} onClick={() => { setAddingRole(false); setNewRole(''); }}>取消</button>}
  </form>;
  const sourceControl = <div className="package-workspace__source">
    <FormSelect aria-label="来源模型" value={sourceChoice} disabled={busy}
      options={[...(draft.baseManifest ? [{ value: '__package__', label: '动作包内已有资源' }] : []), ...[...models.keys()].map(value => ({ value, label: leafName(value), title: value }))]}
      onChange={value => setSource(value)} />
    <button className="btn" type="button" disabled={busy} onClick={() => void chooseModel()}>{editor.modelLoading ? '读取中…' : '更换模型…'}</button>
    <button className="btn" type="button" disabled={busy || !candidates.length} onClick={() => autoCreate(candidates)}>按前缀建角色</button>
  </div>;
  return <div className="package-workspace">
    {!draft.roles.length ? <section className="package-workspace__welcome">
      <h2>{session?.state.packages.length ? '创建一个新的动作包' : '创建你的第一个动作包'}</h2>
      <p>先创建角色，再从模型中收录动作和表情。同一 Live2D 版本的模型可以共用这些资源。</p>
      {roleForm}
      <div className="package-workspace__auto-start"><strong>从模型自动创建</strong><p>按动作名的倒数第二段创建角色。例如 <code>mygo/anon/smile01</code> 收录到「anon」，无前缀的资源收录到「通用」。</p>
        <button className="btn" type="button" disabled={busy} onClick={() => void chooseModel(true)}>选择模型并自动创建角色</button>
      </div>
    </section> : <>
      <div className="package-workspace__package-bar">
        <label>动作包名称<input aria-label="动作包名称" value={draft.name} placeholder="给动作包起个名字" disabled={busy} onChange={event => editor.update({ ...draft, name: event.target.value }, 'package-name')} /></label>
        <span className="package-workspace__summary">{draft.roles.length} 个角色 · {draft.entries.length} 项资源</span>
      </div>
      <div className="package-workspace__roles">
        <nav aria-label="动作包角色">{draft.roles.map(item => <button className="btn" type="button" key={item.name} aria-label={item.name || '通用'} aria-pressed={item.name === role?.name} disabled={busy} onClick={() => { setRoleChoice(item.name); setRenamingRole(undefined); }}>{item.name || '通用'}<span aria-hidden="true">{roleCounts.get(item.name) ?? 0}</span></button>)}</nav>
        <button className="btn" type="button" aria-expanded={addingRole} disabled={busy} onClick={() => { setAddingRole(value => !value); setRenamingRole(undefined); }}><IconPlus width={14} height={14} aria-hidden="true" />添加角色</button>
        <button className="btn" type="button" disabled={busy || !role} aria-expanded={renamingRole !== undefined && renamingRole === role?.name} onClick={() => { if (role) { setRoleRename(role.name); setRenamingRole(role.name); setAddingRole(false); } }}>重命名角色</button>
        <button className="btn package-workspace__remove-role" type="button" disabled={busy} onClick={() => {
          if (!role) return;
          if (entries.length && !window.confirm(`从动作包中移除「${roleName}」及其 ${entries.length} 项资源？保存后生效。`)) return;
          editor.update({ ...draft, roles: draft.roles.filter(item => item.name !== role.name), entries: draft.entries.filter(entry => (entry.owner ?? '') !== role.name) });
        }}>移除角色</button>
      </div>
      {addingRole && <div className="package-workspace__add-role">{roleForm}</div>}
      {renamingRole !== undefined && renamingRole === role?.name && <div className="package-workspace__add-role">
        <form className="package-workspace__role-form" onSubmit={renameRole} onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setRenamingRole(undefined); }
        }}>
          <label>新的角色名称<input autoFocus value={roleRename} disabled={busy} onChange={event => setRoleRename(event.target.value)} /></label>
          <button className="btn btn--primary" type="submit" disabled={busy || !roleRename.trim()}>应用名称</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setRenamingRole(undefined)}>取消</button>
        </form>
      </div>}
      {role && <>
        {!sourceChoice ? <section className="package-workspace__welcome package-workspace__choose-source">
          <h2>为「{roleName}」选择模型</h2>
          <p>模型中的动作和表情可在相同 Live2D 版本的不同模型间使用，目标模型需包含所用参数。</p>
          <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void chooseModel()}>{editor.modelLoading ? '正在读取模型…' : '选择模型…'}</button>
        </section> : <>
        {sourceChoice !== '__package__' && models.get(sourceChoice)?.diagnostics.length ? <p className="package-workspace__diagnostics" role="status">有 {models.get(sourceChoice)!.diagnostics.length} 条模型声明无法读取，保存时会检查所选文件。</p> : null}
        <PerformancePackageTransfer key={`${role.name}:${sourceChoice}`} candidates={candidates} entries={entries} roleName={roleName} sourceControl={sourceControl} disabled={busy}
          onAdd={add} onRemove={remove}
          onDescription={(id, description) => editor.update({ ...draft, entries: draft.entries.map(entry => entry.id === id ? { ...entry, description } : entry) }, `description:${id}`)}
          onPreview={onPreview} resolvePreview={entry => previewBySource.get(packageSelectionIdentity(entry.source))} />
        </>}
      </>}
    </>}
  </div>;
}
