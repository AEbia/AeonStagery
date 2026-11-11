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

export function PerformancePackageManager({ editor }: { editor: PerformancePackageEditor }) {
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
  return <section className="package-manager" aria-label="动作包管理">
    <header><h2>动作包管理</h2><div>
      <button className="btn" type="button" disabled={disabled || !window.aeonStageryAPI?.templates?.importZip} onClick={() => void editor.run(async () => {
        const result = await window.aeonStageryAPI?.templates?.importZip();
        if (!result) throw new Error('动作包导入服务不可用，请重新打开应用。');
        if (!result.success) { if (result.canceled) return false; throw new Error(result.error || '导入失败，请检查 ZIP 文件。'); }
        await templates?.refresh();
        await packages!.adopt(result.package.installPath); editor.choose(result.package.id);
        return true;
      })}>导入 ZIP…</button>
      <button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(async () => {
        const selected = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择动作包目录', properties: ['openDirectory'] });
        const root = selected?.filePaths?.[0]; if (selected?.canceled || !root) return false;
        const next = await packages!.adopt(root);
        const opened = next.packages.find(item => !adopted.some(previous => previous.id === item.id && previous.manifest === item.manifest));
        if (opened) editor.choose(opened.id);
        return true;
      })}>打开动作包文件夹…</button>
      <button className="btn" type="button" disabled={busy} onClick={() => void editor.run(async () => { await templates?.refresh(); await packages?.refreshInstalledPackages(); })}>刷新</button>
    </div></header>
    {dirty && <p>先保存编辑中的草稿，再导入、更新或调整动作包。</p>}
    {session?.diagnostics.map(issue => <p key={`${issue.code}:${issue.key}`} role="status">「{issue.key}」升级未完成，继续使用当前版本。修复来源后点击刷新。</p>)}
    <p>包按下面的顺序参与播放，同名资源优先使用排在前面的包。</p>
    <ol className="package-manager__list">{adopted.map((item, index) => {
      const manifest = session?.manifests.find(manifest => manifest.template.id === item.id);
      const update = installed.find(pkg => pkg.manifest.template.id === item.id && valid(pkg.manifest.template.version) && gt(pkg.manifest.template.version, item.version));
      return <li key={item.id}>
        <div><strong>{manifest?.template.name ?? item.id}</strong><span>v{item.version} · {manifest?.performanceResources?.entries.length ?? 0} 项{item.edited ? ' · 已保留本地编辑' : ''}</span></div>
        <button className="btn" type="button" disabled={busy} onClick={() => editor.choose(item.id)}>编辑</button>
        {[-1, 1].map(direction => <button className="btn" type="button" key={direction} disabled={disabled || index + direction < 0 || index + direction >= adopted.length} aria-label={`${direction < 0 ? '上移' : '下移'} ${manifest?.template.name ?? item.id}`} onClick={() => void editor.run(async () => {
          const ids = adopted.map(item => item.id); [ids[index], ids[index + direction]] = [ids[index + direction], ids[index]];
          await packages!.setPackageOrder(ids);
        })}>{direction < 0 ? '上移' : '下移'}</button>)}
        {update && <button className="btn" type="button" disabled={disabled} onClick={() => {
          if (window.confirm(`更新到 v${update.manifest.template.version}？当前编辑会保留在上一版本中。`)) void editor.run(() => packages!.adopt(update.source.packageRoot));
        }}>更新至 v{update.manifest.template.version}</button>}
        {item.previous && <button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(() => packages!.restorePackage(item.id))}>恢复上一版本</button>}
        <button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(async () => {
          if (!editor.services?.fileAccess) throw new Error('文件服务不可用，请重新打开项目。');
          const usages = await findProjectPerformanceUsages(project, app?.stores.document.getCurrentSceneDocumentView() ?? null, editor.services.fileAccess, item.id, manifest?.performanceResources?.entries ?? []);
          if (usages.length) throw new Error(`请先替换场景中的引用：${usages.map(item => `${item.scene}（${item.count} 处）`).join('、')}`);
          await packages!.removePackage(item.id); editor.forget(item.id);
        })}>从项目移除</button>
      </li>;
    })}</ol>
    {installed.filter(item => !adopted.some(pkg => pkg.id === item.manifest.template.id)).map(item => <div className="package-manager__installed" key={item.manifest.template.id}>
      <span>本机动作包 · {item.manifest.template.name}</span><button className="btn" type="button" disabled={disabled} onClick={() => void editor.run(async () => { await packages!.adopt(item.source.packageRoot); editor.choose(item.manifest.template.id); })}>加入并编辑</button>
    </div>)}
  </section>;
}
