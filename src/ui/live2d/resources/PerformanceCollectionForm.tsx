import { useState } from 'react';
import type { PerformanceItem } from '../performanceBrowserModel';
import type { PerformanceResourceData } from './usePerformanceResourceData';

export function PerformanceCollectionForm({ data, items, busy, run, onCollected, onCancel }: {
  data: PerformanceResourceData; items: readonly PerformanceItem[]; busy: boolean;
  run: (action: () => Promise<unknown>, message?: string) => Promise<void>;
  onCollected: (packageId: string, skippedFiles: number) => void; onCancel: () => void;
}) {
  const [role, setRole] = useState('');
  const [preserveRoles, setPreserveRoles] = useState(() => new Set(items.map(item => item.group)).size > 1);
  const [name, setName] = useState<string | null>(null);
  const [destination, setDestination] = useState('');
  const packageName = name ?? (preserveRoles ? '模型动作包' : role.trim() ? `${role.trim()}动作包` : '');
  const motionCount = items.filter(item => item.kind === 'motion').length;
  const expressionCount = items.length - motionCount;
  return <form className="performance-packages__extract" aria-label="收录到动作库" onSubmit={event => {
    event.preventDefault();
    if ((!preserveRoles && !role.trim()) || !packageName.trim() || !items.length) return;
    void run(async () => {
      const { fileAccess: files } = data.services ?? {};
      if (!files || !data.packages) throw new Error('文件服务不可用，请重新打开项目。');
      const userData = destination ? null : await window.aeonStageryAPI?.app?.getUserDataPath();
      if (!destination && !userData) throw new Error('请选择动作包的保存目录。');
      const parent = destination || await files.join(userData!, 'templates');
      const id = `performances-${crypto.randomUUID()}`;
      const target = await files.join(parent, id);
      const descriptions = Object.fromEntries(items.filter(item => item.description?.trim()).map(item => [item.sourceKey ?? item.key, item.description!]));
      const result = await data.packages.createFromModel({
        model: items[0].model, destination: target, id, name: packageName.trim(), version: '1.0.0',
        ...(preserveRoles ? {} : { owner: role.trim() }),
        resources: items.map(item => ({ kind: item.kind, key: item.sourceKey ?? item.key })), descriptions,
      });
      await data.templates?.refresh();
      await data.packages.adopt(target);
      onCollected(id, result.diagnostics.length);
      return result;
    }, '已收录到动作库');
  }}>
    <p className="performance-library__hint">将 {motionCount} 个动作和 {expressionCount} 个表情保存为新动作包，资源名称保持原样。</p>
    <label className="performance-library__checkbox"><input type="checkbox" checked={preserveRoles} disabled={busy} onChange={event => setPreserveRoles(event.target.checked)} /><span>保留模型中的角色分组</span></label>
    {preserveRoles ? <p className="performance-library__hint">按原分组收录多个角色的资源，收录后可在包内重新分配。</p>
      : <label>角色名<input className="settings-dialog__input" aria-label="角色名" required autoFocus value={role} onChange={event => setRole(event.target.value)} placeholder="填写这些资源所属的角色" /></label>}
    <label>动作包名称<input className="settings-dialog__input" aria-label="动作包名称" required value={packageName} onChange={event => setName(event.target.value)} /></label>
    <details><summary>保存位置</summary>
      <label>保存目录<input className="settings-dialog__input" aria-label="保存目录" value={destination} placeholder="本机动作库" onChange={event => setDestination(event.target.value)} /></label>
      <button type="button" className="btn" disabled={busy} onClick={() => void run(async () => {
        const result = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择动作包保存目录', properties: ['openDirectory'] });
        if (!result?.canceled && result?.filePaths?.[0]) setDestination(result.filePaths[0]);
      })}>选择目录…</button>
    </details>
    <div className="performance-resources__toolbar">
      <button className="btn btn--primary" type="submit" disabled={busy || !data.project || (!preserveRoles && !role.trim()) || !packageName.trim()}>确认收录</button>
      <button className="btn" type="button" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </form>;
}
