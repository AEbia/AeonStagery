import { useMemo, useState } from 'react';
import { gt, valid } from 'semver';
import type { LoadedTemplatePackage } from '../../../services/template-package';
import type { ActivePerformancePackage } from '../../../services/live2d/PerformancePackageService';
import { listLegacyPerformancePackages, type LegacyPerformancePackage } from '../../../services/live2d/legacyPerformanceUpgrade';
import { resolveLocalModelReadPath } from '../../../services/io/localModelReadPath';
import { findProjectPerformanceUsages } from '../../../services/live2d/PerformanceUsage';
import { useOptionalApp } from '../../context/AppContext';
import type { PerformancePackageEditor } from './usePerformancePackageEditor';
import { InAppConfirmDialog } from './InAppConfirmDialog';
import { LegacyPerformanceUpgradeDialog } from './LegacyPerformanceUpgradeDialog';
import { formatRuntimeFamilyBadge } from './workbenchPackageOperations';

export async function exportPerformancePackage(editor: PerformancePackageEditor): Promise<boolean> {
  const active = editor.session?.packages?.find(item => item.id === editor.choice);
  const adopted = editor.session?.state.packages.find(item => item.id === editor.choice);
  const { fileAccess, projectResources } = editor.services ?? {};
  if ((!active && !adopted) || !editor.packages || !fileAccess) throw new Error('请先保存动作包，再导出 ZIP。');
  const id = active?.id ?? adopted!.id;
  const target = await window.aeonStageryAPI?.dialog.showSave({ title: '导出动作包 ZIP', defaultPath: `${editor.current?.name || id}.zip`, filters: [{ name: '动作包 ZIP', extensions: ['zip'] }] });
  if (target?.canceled) return false;
  const root = active?.scope === 'library'
    ? active.root
    : await fileAccess.dirname(await resolveLocalModelReadPath(active?.manifestPath ?? adopted!.manifest, fileAccess, projectResources));
  const chunks: ArrayBuffer[] = [];
  await editor.packages.exportArchive(root, async bytes => { chunks.push(bytes.slice().buffer); });
  if (target?.filePath && fileAccess.writeBinaryFile) {
    const output = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) { output.set(new Uint8Array(chunk), offset); offset += chunk.byteLength; }
    await fileAccess.writeBinaryFile(target.filePath, output.buffer);
  } else {
    const url = URL.createObjectURL(new Blob(chunks, { type: 'application/zip' }));
    const link = window.document.createElement('a'); link.href = url; link.download = `${id}.zip`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return true;
}

export function PerformancePackageManager({ editor, onClose }: { editor: PerformancePackageEditor; onClose?: () => void }) {
  const app = useOptionalApp();
  const { packages, session, templates, busy, project, dirty, dirtyIds, canSave } = editor;
  const [confirmUpdate, setConfirmUpdate] = useState<{ name: string; version: string; root: string } | null>(null);
  const [upgradingPackage, setUpgradingPackage] = useState<LegacyPerformancePackage | null>(null);
  const activePackages = useMemo<readonly ActivePerformancePackage[]>(() => {
    if (!session) return [];
    if (session.packages) return session.packages;
    return session.state.packages.flatMap(adopted => {
      const manifest = session.manifests.find(item => item.template.id === adopted.id);
      if (!manifest) return [];
      return [{
        id: adopted.id,
        version: adopted.version,
        scope: 'project' as const,
        root: adopted.manifest.slice(0, adopted.manifest.lastIndexOf('/')),
        manifestPath: adopted.manifest,
        revision: adopted.manifest,
        manifest,
        adopted,
      }];
    });
  }, [session]);
  const installed = useMemo(() => {
    const result = new Map<string, LoadedTemplatePackage>();
    for (const item of templates?.getPackages() ?? []) {
      if (item.source.scope === 'project' || !item.manifest.performanceResources) continue;
      const previous = result.get(item.manifest.template.id);
      if (!previous || valid(item.manifest.template.version) && valid(previous.manifest.template.version) && gt(item.manifest.template.version, previous.manifest.template.version)) result.set(item.manifest.template.id, item);
    }
    return [...result.values()];
  }, [templates, session]);
  const disabledLibraryPackages = session?.disabledLibraryPackages ?? [];
  const legacyPackages = useMemo(
    () => listLegacyPerformancePackages(templates?.getPackages() ?? []),
    [templates, session],
  );
  const baseDisabled = busy || !packages || !canSave;
  const projectBaseDisabled = busy || !project || !packages;
  const canDeleteLibrary = Boolean(window.aeonStageryAPI?.templates?.deletePackage);

  return (
    <section className="package-manager" aria-label="动作包管理">
      <header className="package-manager__header">
        <div>
          <h2>动作包管理</h2>
          {activePackages.length > 1 && <span>按顺序生效，存在同名动作或表情时优先使用排在前面的动作包</span>}
        </div>
        <div className="package-manager__toolbar">
          <button className="btn" type="button" disabled={busy || !packages || !window.aeonStageryAPI?.templates?.importZip} onClick={() => void editor.run(async () => {
            const result = await window.aeonStageryAPI?.templates?.importZip();
            if (!result) throw new Error('暂时无法导入 ZIP，请重启应用后再试。');
            if (!result.success) { if (result.canceled) return false; throw new Error(result.error || '导入失败，请检查 ZIP 文件。'); }
            await templates?.refresh();
            if (project) {
              const state = await packages!.readState();
              if (state.packages.some(item => item.id === result.package.id)) {
                await packages!.adopt(result.package.installPath);
              } else if (state.disabledPackageIds?.includes(result.package.id)) {
                await packages!.enablePackage(result.package.id);
              }
            }
            editor.choose(result.package.id);
            onClose?.();
            return true;
          })}>导入 ZIP…</button>
          <button className="btn" type="button" disabled={baseDisabled} onClick={() => void editor.run(async () => {
            const selected = await window.aeonStageryAPI?.dialog.showOpen({ title: '选择动作包文件夹', properties: ['openDirectory'] });
            const root = selected?.filePaths?.[0]; if (selected?.canceled || !root) return false;
            const imported = await packages!.importPackage(root);
            editor.choose(imported.template.id);
            onClose?.();
            return true;
          })}>导入文件夹…</button>
          <button className="btn" type="button" disabled={busy} onClick={() => void editor.run(async () => { await templates?.refresh(); await packages?.refreshInstalledPackages(); })}>刷新</button>
          {onClose && <button className="btn btn--primary" type="button" disabled={busy} onClick={onClose}>返回编辑</button>}
        </div>
      </header>
      {dirty && <p className="package-manager__hint">有未保存的动作包草稿；你仍可导入、排序或切换到其他动作包，但需先保存对应动作包后再更新或移除它。</p>}
      {session?.diagnostics.map(issue => (
        <p className="package-manager__hint" key={`${issue.code}:${issue.key}`} role="status">
          {issue.code === 'update-skipped-edited'
            ? `「${issue.key}」${issue.message}`
            : `「${issue.key}」未能完成更新，目前仍在使用旧版本。修复来源后点「刷新」重试。`}
        </p>
      ))}
      {activePackages.length > 0 ? (
        <ol className="package-manager__list">
          {activePackages.map((item, index) => {
            const installedEntry = installed.find(pkg => pkg.manifest.template.id === item.id);
            const update = item.scope === 'project'
              ? installed.find(pkg => pkg.manifest.template.id === item.id && valid(pkg.manifest.template.version) && gt(pkg.manifest.template.version, item.version))
              : undefined;
            const deleteRoot = item.scope === 'library' ? item.root : installedEntry?.source.packageRoot;
            const isItemDirty = dirtyIds.has(item.id);
            const runtimeBadge = formatRuntimeFamilyBadge(item.manifest);
            const scopeHint = item.scope === 'library'
              ? '跨项目共享'
              : item.adopted?.edited
                ? '已在当前项目修改'
                : installedEntry
                  ? '跨项目共享'
                  : '仅当前项目';
            const hasMoreActions = Boolean(
              (item.scope === 'project' && !installedEntry && packages?.supportsSharedLibrary)
              || item.adopted?.previous
              || (deleteRoot && canDeleteLibrary),
            );
            const itemName = item.manifest.template.name ?? item.id;
            return (
              <li key={item.id} className="package-manager__row">
                <div className="package-manager__info">
                  <strong>{itemName}</strong>
                  <span>
                    v{item.version} · {item.manifest.performanceResources?.entries.length ?? 0} 项
                    {runtimeBadge ? ` · ${runtimeBadge}` : ''}
                    {` · ${scopeHint}`}
                    {isItemDirty ? ' · 未保存' : ''}
                  </span>
                </div>
                <div className="package-manager__actions">
                  <button className="btn" type="button" disabled={busy} onClick={() => { editor.choose(item.id); onClose?.(); }}>编辑</button>
                  {activePackages.length > 1 && [-1, 1].map(direction => (
                    <button
                      className="btn"
                      type="button"
                      key={direction}
                      disabled={baseDisabled || index + direction < 0 || index + direction >= activePackages.length}
                      aria-label={`${direction < 0 ? '上移' : '下移'} ${itemName}`}
                      onClick={() => void editor.run(async () => {
                        const ids = activePackages.map(pkg => pkg.id);
                        [ids[index], ids[index + direction]] = [ids[index + direction], ids[index]];
                        await packages!.setPackageOrder(ids);
                      })}
                    >
                      {direction < 0 ? '上移' : '下移'}
                    </button>
                  ))}
                  {update && (
                    <button
                      className="btn btn--primary"
                      type="button"
                      disabled={projectBaseDisabled || isItemDirty}
                      title={isItemDirty ? '请先保存此动作包的修改' : undefined}
                      onClick={() => setConfirmUpdate({ name: itemName, version: update.manifest.template.version, root: update.source.packageRoot })}
                    >
                      更新到 v{update.manifest.template.version}
                    </button>
                  )}
                  {project && (
                    <button
                      className="btn"
                      type="button"
                      disabled={projectBaseDisabled || isItemDirty}
                      title={isItemDirty ? '请先保存此动作包的修改' : undefined}
                      onClick={() => void editor.run(async () => {
                        if (!editor.services?.fileAccess) throw new Error('暂时无法读取项目文件，请重新打开项目。');
                        const usages = await findProjectPerformanceUsages(project, app?.stores.document.getCurrentSceneDocumentView() ?? null, editor.services.fileAccess, item.id, item.manifest.performanceResources?.entries ?? []);
                        if (usages.length) throw new Error(`这个动作包还在场景里用着，请先换掉这些引用再移除：${usages.map(usage => `${usage.scene}（${usage.count} 处）`).join('、')}`);
                        await packages!.removePackage(item.id, { disableShared: Boolean(item.scope === 'library' || installedEntry) });
                        editor.forget(item.id);
                      })}
                    >
                      从项目移除
                    </button>
                  )}
                  {hasMoreActions && (
                    <details className="package-manager__more">
                      <summary className="btn" aria-label={`更多操作 ${itemName}`}>•••</summary>
                      <div className="package-manager__more-menu">
                        {item.scope === 'project' && !installedEntry && packages?.supportsSharedLibrary && (
                          <button
                            className="btn"
                            type="button"
                            disabled={projectBaseDisabled || isItemDirty}
                            onClick={() => void editor.run(async () => {
                              if (!editor.services?.fileAccess) throw new Error('暂时无法读取项目文件，请重新打开项目。');
                              const root = await editor.services.fileAccess.dirname(await resolveLocalModelReadPath(item.manifestPath, editor.services.fileAccess, editor.services.projectResources));
                              await packages.importPackage(root);
                            })}
                          >
                            共享到本机
                          </button>
                        )}
                        {item.adopted?.previous && (
                          <button
                            className="btn"
                            type="button"
                            disabled={projectBaseDisabled || isItemDirty}
                            onClick={() => void editor.run(() => packages!.restorePackage(item.id))}
                          >
                            恢复上一版本
                          </button>
                        )}
                        {deleteRoot && canDeleteLibrary && (
                          <button
                            className="btn package-manager__delete"
                            type="button"
                            disabled={busy || isItemDirty}
                            onClick={() => void editor.run(async () => {
                              if (project) {
                                if (!editor.services?.fileAccess) throw new Error('暂时无法读取项目文件，请重新打开项目。');
                                const usages = await findProjectPerformanceUsages(project, app?.stores.document.getCurrentSceneDocumentView() ?? null, editor.services.fileAccess, item.id, item.manifest.performanceResources?.entries ?? []);
                                if (usages.length) throw new Error(`这个动作包还在场景里用着，请先换掉这些引用再删除：${usages.map(usage => `${usage.scene}（${usage.count} 处）`).join('、')}`);
                              }
                              const result = await window.aeonStageryAPI?.templates?.deletePackage?.({ id: item.id, packageRoot: deleteRoot });
                              if (!result) throw new Error('当前环境不支持删除本机动作包。');
                              if (!result.success) { if (result.canceled) return false; throw new Error(result.error || '删除动作包失败。'); }
                              if (project && (item.adopted || session?.state.packageOrder?.includes(item.id))) await packages!.removePackage(item.id);
                              await templates?.refresh();
                              editor.forget(item.id);
                              return true;
                            })}
                          >
                            删除本机动作包
                          </button>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="package-manager__empty">当前尚无可用动作包，可新建动作包，或导入 ZIP / 文件夹。</p>
      )}
      {legacyPackages.length > 0 && (
        <div className="package-manager__disabled-group">
          <h3>旧版表演包</h3>
          {legacyPackages.map(item => (
            <div className="package-manager__row" key={item.id}>
              <div className="package-manager__info">
                <strong>{item.name}</strong>
                <span>
                  v{item.version} · {item.roles.length} 角色 · {item.totalEntries} 项 · {item.scope === 'project' ? '仅当前项目' : '跨项目共享'}
                </span>
              </div>
              <div className="package-manager__actions">
                <button
                  className="btn btn--primary"
                  type="button"
                  disabled={busy || !packages}
                  onClick={() => setUpgradingPackage(item)}
                >
                  升级…
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {project && disabledLibraryPackages.length > 0 && (
        <div className="package-manager__disabled-group">
          <h3>当前项目已停用的本机动作包</h3>
          {disabledLibraryPackages.map(item => (
            <div className="package-manager__installed" key={item.id}>
              <span>本机动作包（当前项目已停用）· {item.name}</span>
              <button
                className="btn"
                type="button"
                disabled={projectBaseDisabled}
                onClick={() => void editor.run(async () => { await packages!.enablePackage(item.id); editor.choose(item.id); onClose?.(); })}
              >
                重新启用
              </button>
            </div>
          ))}
        </div>
      )}

      {upgradingPackage && (
        <LegacyPerformanceUpgradeDialog
          pkg={upgradingPackage}
          editor={editor}
          onCancel={() => setUpgradingPackage(null)}
          onUpgraded={packageId => {
            setUpgradingPackage(null);
            editor.choose(packageId);
            onClose?.();
          }}
        />
      )}
      {confirmUpdate && (
        <InAppConfirmDialog
          title={`更新「${confirmUpdate.name}」到 v${confirmUpdate.version}？`}
          description="之前的本地修改会备份在上一版本里，随时可以从更多操作中恢复。"
          confirmLabel={`更新到 v${confirmUpdate.version}`}
          busy={busy}
          onConfirm={() => {
            const targetRoot = confirmUpdate.root;
            setConfirmUpdate(null);
            void editor.run(() => packages!.adopt(targetRoot));
          }}
          onCancel={() => setConfirmUpdate(null)}
        />
      )}
    </section>
  );
}
