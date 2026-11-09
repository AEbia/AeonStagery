import { useMemo } from 'react';
import type { LoadedTemplatePackage } from '../../../services/template-package/TemplatePackageManifest';
import { gt, valid } from 'semver';
import { PerformanceModelBar } from './PerformanceModelBar';
import { IconChevronDown, IconChevronUp } from '../../icons';
import type { PerformanceResourceData } from './usePerformanceResourceData';

export function PerformancePackagesView({ data, busy, run }: {
  data: PerformanceResourceData; busy: boolean; run: (action: () => Promise<unknown>, message?: string) => Promise<void>;
}) {
  const { packages, session, project, services, templates } = data;
  const adopted = session?.state.packages ?? [];
  const installed = useMemo(() => {
    const result = new Map<string, LoadedTemplatePackage>();
    for (const item of templates?.getPackages() ?? []) {
      if (item.source.scope === 'project' || !item.manifest.performanceResources || adopted.some(adopted => adopted.id === item.manifest.template.id)) continue;
      const previous = result.get(item.manifest.template.id);
      if (!previous || (valid(item.manifest.template.version) && valid(previous.manifest.template.version) && gt(item.manifest.template.version, previous.manifest.template.version))) result.set(item.manifest.template.id, item);
    }
    return [...result.values()];
  }, [templates, session, adopted]);
  const pickDirectory = async (title: string) => {
    const result = await window.aeonStageryAPI?.dialog.showOpen({ title, properties: ['openDirectory'] });
    return result?.canceled ? undefined : result?.filePaths?.[0];
  };
  const exportPackage = async (packageId: string) => {
    const item = adopted.find(item => item.id === packageId);
    if (!item || !packages || !services?.fileAccess || !services.projectResources) throw new Error('动作包不可用，请刷新重试。');
    const target = await window.aeonStageryAPI?.dialog.showSave({ title: '导出动作包 ZIP', defaultPath: `${packageId}.zip`, filters: [{ name: '动作包 ZIP', extensions: ['zip'] }] });
    if (target?.canceled) return false;
    const root = await services.fileAccess.dirname(await services.projectResources.resolveForRead(item.manifest));
    const chunks: ArrayBuffer[] = [];
    await packages.exportArchive(root, async bytes => { chunks.push(bytes.slice().buffer); });
    if (target?.filePath && services.fileAccess.writeBinaryFile) {
      const output = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.byteLength, 0));
      let offset = 0;
      for (const chunk of chunks) { output.set(new Uint8Array(chunk), offset); offset += chunk.byteLength; }
      await services.fileAccess.writeBinaryFile(target.filePath, output.buffer);
    } else {
      const url = URL.createObjectURL(new Blob(chunks, { type: 'application/zip' }));
      const link = window.document.createElement('a'); link.href = url; link.download = `${packageId}.zip`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    return true;
  };
  return <div className="performance-resources__auxiliary">
    <section aria-label="项目动作包">
      <h3>项目动作包</h3><p className="performance-library__hint">多个动作包包含同一角色的同名动作时，优先使用排在前面的包。模型自带动作优先于动作包。</p>
      {!adopted.length && <p className="settings-dialog__message">添加已有动作包，或从左侧选择项目模型收录动作。</p>}
      <ol className="performance-packages__list">{adopted.map((item, index) => {
        const manifest = session?.manifests.find(manifest => manifest.template.id === item.id);
        return <li role="group" aria-label={`动作包 ${manifest?.template.name ?? item.id}`} key={item.id}>
          <span className="performance-packages__position">{index + 1}</span>
          <div className="performance-packages__name"><strong>{manifest?.template.name ?? item.id}</strong><span>{manifest?.performanceResources?.entries.length ?? 0} 个资源</span></div>
          <div className="performance-resources__toolbar">
            {([-1, 1] as const).map(direction => <button type="button" className="btn btn--icon" key={direction} aria-label={direction < 0 ? '上移' : '下移'} disabled={busy || !project || index + direction < 0 || index + direction >= adopted.length} onClick={() => void run(async () => {
              const ids = adopted.map(item => item.id); [ids[index], ids[index + direction]] = [ids[index + direction], ids[index]]; await packages!.setPackageOrder(ids);
            }, '优先顺序已保存')}>{direction < 0 ? <IconChevronUp width={14} height={14} /> : <IconChevronDown width={14} height={14} />}</button>)}
            <button type="button" className="btn" disabled={busy || !project} onClick={() => void run(() => exportPackage(item.id), '动作包已导出')}>导出 ZIP</button>
          </div>
        </li>;
      })}</ol>
    </section>
    <section aria-label="添加动作包">
      <h3>添加动作包</h3>
      {installed.length > 0 && <><p className="performance-library__hint">本机已安装、尚未采用</p><ul className="performance-packages__list">{installed.map(item => <li key={item.manifest.template.id}>
        <div className="performance-packages__name"><strong>{item.manifest.template.name}</strong><span>{item.manifest.performanceResources?.entries.length ?? 0} 个资源</span></div>
        <button className="btn" type="button" disabled={busy || !project} aria-label={`采用 ${item.manifest.template.name}`} onClick={() => void run(() => packages!.adopt(item.source.packageRoot), '动作包已采用到项目')}>采用</button>
      </li>)}</ul></>}
      <div className="performance-resources__toolbar">
        <button type="button" className="btn" disabled={busy || !project} onClick={() => void run(async () => {
          const path = await pickDirectory('选择动作包目录'); if (!path) return false; await packages!.adopt(path); return true;
        }, '动作包已采用到项目')}>从文件夹采用…</button>
      </div>
    </section>
    {data.model && <section aria-label="模型默认角色"><h3>模型默认角色</h3><p className="performance-library__hint">为模型选择默认使用的动作包角色。</p><PerformanceModelBar data={data} busy={busy} run={run} /></section>}
  </div>;
}
