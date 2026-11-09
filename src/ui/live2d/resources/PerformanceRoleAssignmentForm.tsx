import { useId, useState } from 'react';
import type { PerformanceItem } from '../performanceBrowserModel';
import type { PerformanceResourceData } from './usePerformanceResourceData';

export function PerformanceRoleAssignmentForm({ data, items, busy, run, onAssigned, onCancel }: {
  data: PerformanceResourceData; items: readonly PerformanceItem[]; busy: boolean;
  run: (action: () => Promise<unknown>, message?: string) => Promise<void>;
  onAssigned: () => void; onCancel: () => void;
}) {
  const initialOwner = items.every(item => item.owner === items[0]?.owner) ? items[0]?.owner : undefined;
  const [owner, setOwner] = useState(initialOwner ?? '');
  const [shared, setShared] = useState(false);
  const suggestionsId = useId();
  const owners = [...new Set([
    ...(data.session?.manifests.flatMap(manifest => manifest.performanceResources?.entries.flatMap(entry => entry.owner ? [entry.owner] : []) ?? []) ?? []),
    ...(data.modelOptions.map(item => item.label)),
  ])];
  return <form className="performance-packages__extract" aria-label="分配动作角色" onSubmit={event => {
    event.preventDefault();
    if (!items.length || (!shared && !owner.trim())) return;
    void run(async () => {
      const namespace = items[0].namespace;
      if (!data.packages || !namespace || items.some(item => item.namespace !== namespace || !item.packageEntry)) {
        throw new Error('待分配的动作已变更，请刷新后重新选择。');
      }
      await data.packages.writeOwners(namespace, Object.fromEntries(items.map(item => [item.packageEntry!.id, shared ? null : owner.trim()])));
      onAssigned();
    }, '动作角色已保存');
  }}>
    <p className="performance-library__hint">将所选的 {items.length} 个资源分配给角色。制作时，显示名称匹配此角色后优先展示这些动作。</p>
    <ul className="performance-library__assignment-items">{items.map(item => <li key={item.id}><strong>{item.name}</strong><span>{item.owner || '通用'}</span></li>)}</ul>
    <label className="performance-library__checkbox"><input type="checkbox" checked={shared} disabled={busy} onChange={event => setShared(event.target.checked)} /><span>设为通用动作</span></label>
    <label>角色名<input className="settings-dialog__input" aria-label="角色名" autoFocus required={!shared} disabled={busy || shared}
      list={suggestionsId} value={owner} onChange={event => setOwner(event.target.value)} placeholder="填写角色的显示名称" /></label>
    <datalist id={suggestionsId}>{owners.map(value => <option key={value} value={value} />)}</datalist>
    <p className="performance-library__hint">角色归属保存到本项目的动作包，导出时一并包含。</p>
    <div className="performance-resources__toolbar">
      <button type="submit" className="btn btn--primary" disabled={busy || !data.project || (!shared && !owner.trim())}>保存分配</button>
      <button type="button" className="btn" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </form>;
}
