import { useMemo } from 'react';
import { gt, valid } from 'semver';
import type { LoadedTemplatePackage } from '../../../services/template-package';
import { findProjectPerformanceUsages } from '../../../services/live2d/PerformanceUsage';
import { useOptionalApp } from '../../context/AppContext';
import type { PerformancePackageEditor } from './usePerformancePackageEditor';

export async function exportPerformancePackage(editor: PerformancePackageEditor): Promise<boolean> {
  const item = editor.session?.state.packages.find(item => item.id === editor.choice);
  const { fileAccess, projectResources } = editor.services ?? {};
  if (!item || !editor.packages || !fileAccess || !projectResources) throw new Error('请先保存动作包，再导出 ZIP。');
  const target = await window.aeonStageryAPI?.dialog.showSave({ title: '导出动作包 ZIP', defaultPath: `${editor.current?.name || item.id}.zip`, filters: [{ name: '动作包 ZIP', extensions: ['zip'] }] });
  if (target?.canceled) return false;
  const root = await fileAccess.dirname(await projectResources.resolveForRead(item.manifest));
  const chunks: ArrayBuffer[] = [];
  await editor.packages.exportArchive(root, async bytes => { chunks.push(bytes.slice().buffer); });
  if (target?.filePath && fileAccess.writeBinaryFile) {
    const output = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) { output.set(new Uint8Array(chunk), offset); offset += chunk.byteLength; }
    await fileAccess.writeBinaryFile(target.filePath, output.buffer);
  } else {
    const url = URL.createObjectURL(new Blob(chunks, { type: 'application/zip' }));
    const link = window.document.createElement('a'); link.href = url; link.download = `${item.id}.zip`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return true;
}

export function PerformancePackageManager({ editor, onClose }: { editor: PerformancePackageEditor; onClose?: () => void }) {
  const app = useOptionalApp();
  const { packages, session, templates, busy, project, dirty } = editor;
  const adopted = session?.state.packages ?? [];
  const installed = useMemo(() => {
    const result = new Map<string, LoadedTemplatePackage>();
    for (const item of templates?.getPackages() ?? []) {
      if (item.source.scope === 'project' || !item.manifest.performanceResources) continue;
      const previous = result.get(item.manifest.template.id);
      if (!previous || valid(item.manifest.template.version) && valid(previous.manifest.template.version) && gt(item.manifest.template.version, previous.manifest.template.version)) result.set(item.manifest.template.id, item);
    }
    return [...result.values()];
  }, [templates, session]);
  const disabled = busy || !project || !packages || dirty;
  const availableInstalled = installed.filter(item => !adopted.some(pkg => pkg.id === item.manifest.template.id));
  return <section className="package-manager" aria-label="动作包管理">
    <header><h2>动作包管理</h2><div>
      <button className="btn" type="button" disabled={disabled || !window.aeonStageryAPI?.templates?.importZip} onClick={() => void editor.run(async () => {
        const result = await window.aeonStageryAPI?.templates?.importZip();
        if (!result) throw new Error('暂时无法导入 ZIP，请重启应用后再试。');
        if (!result.success) { if (result.canceled) return false; throw new Error(result.error || '导入失败，请检查 ZIP 文件。'); }
        await templates?.refresh();
        await packages!.adopt(result.package.installPath); editor.choose(result.package.id);
        onClose?.();
        return true;
      })}>导入 ZIP…</button>
      <button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(async () => {
        const selected = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择动作包文件夹', properties: ['openDirectory'] });
        const root = selected?.filePaths?.[0]; if (selected?.canceled || !root) return false;
        const next = await packages!.adopt(root);
        const opened = next.packages.find(item => !adopted.some(previous => previous.id === item.id && previous.manifest === item.manifest));
        if (opened) { editor.choose(opened.id); onClose?.(); }
        return true;
      })}>导入文件夹…</button>
      <button className="btn" type="button" disabled={busy} onClick={() => void editor.run(async () => { await templates?.refresh(); await packages?.refreshInstalledPackages(); })}>刷新</button>
    </div></header>
    {dirty && <p>当前有未保存的修改，请先保存后再导入、更新或调整顺序。</p>}
    {session?.diagnostics.map(issue => <p key={`${issue.code}:${issue.key}`} role="status">「{issue.key}」未能完成更新，目前仍在使用旧版本。修复来源后点「刷新」重试。</p>)}
    {adopted.length > 1 && <p>动作包按列表顺序生效；存在同名动作或表情时，优先使用排在前面的动作包。</p>}
    {adopted.length > 0 ? <ol className="package-manager__list">{adopted.map((item, index) => {
      const manifest = session?.manifests.find(manifest => manifest.template.id === item.id);
      const update = installed.find(pkg => pkg.manifest.template.id === item.id && valid(pkg.manifest.template.version) && gt(pkg.manifest.template.version, item.version));
      return <li key={item.id}>
        <div><strong>{manifest?.template.name ?? item.id}</strong><span>v{item.version} · {manifest?.performanceResources?.entries.length ?? 0} 项{item.edited ? ' · 已在本地修改' : ''}</span></div>
        <button className="btn" type="button" disabled={busy} onClick={() => { editor.choose(item.id); onClose?.(); }}>编辑</button>
        {adopted.length > 1 && [-1, 1].map(direction => <button className="btn" type="button" key={direction} disabled={disabled || index + direction < 0 || index + direction >= adopted.length} aria-label={`${direction < 0 ? '上移' : '下移'} ${manifest?.template.name ?? item.id}`} onClick={() => void editor.run(async () => {
          const ids = adopted.map(item => item.id); [ids[index], ids[index + direction]] = [ids[index + direction], ids[index]];
          await packages!.setPackageOrder(ids);
        })}>{direction < 0 ? '上移' : '下移'}</button>)}
        {update && <button className="btn" type="button" disabled={disabled} onClick={() => {
          if (window.confirm(`确定更新到 v${update.manifest.template.version} 吗？之前的本地修改会备份在上一版本里，随时可以恢复。`)) void editor.run(() => packages!.adopt(update.source.packageRoot));
        }}>更新到 v{update.manifest.template.version}</button>}
        {item.previous && <button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(() => packages!.restorePackage(item.id))}>恢复上一版本</button>}
        <button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(async () => {
          if (!editor.services?.fileAccess) throw new Error('暂时无法读取项目文件，请重新打开项目。');
          const usages = await findProjectPerformanceUsages(project, app?.stores.document.getCurrentSceneDocumentView() ?? null, editor.services.fileAccess, item.id, manifest?.performanceResources?.entries ?? []);
          if (usages.length) throw new Error(`这个动作包还在场景里用着，请先换掉这些引用再移除：${usages.map(item => `${item.scene}（${item.count} 处）`).join('、')}`);
          await packages!.removePackage(item.id); editor.forget(item.id);
        })}>从项目移除</button>
      </li>;
    })}</ol> : <p className="package-manager__empty">当前项目尚未加入动作包，可导入 ZIP 或文件夹。</p>}
    {availableInstalled.map(item => <div className="package-manager__installed" key={item.manifest.template.id}>
      <span>本机动作包 · {item.manifest.template.name}</span><button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(async () => { await packages!.adopt(item.source.packageRoot); editor.choose(item.manifest.template.id); onClose?.(); })}>加入并编辑</button>
    </div>)}
  </section>;
}
