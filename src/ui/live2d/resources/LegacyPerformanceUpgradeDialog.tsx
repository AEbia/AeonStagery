import { useId, useMemo, useState } from 'react';
import {
  buildLegacyUpgradeDraft,
  matchLegacyRoleEntries,
  type LegacyPerformanceEntry,
  type LegacyPerformancePackage,
} from '../../../services/live2d/legacyPerformanceUpgrade';
import type { Live2DPerformanceReadResult, Live2DPerformanceSource } from '../../../services/live2d/Live2DPerformanceSources';
import { FormSelect } from '../../FormSelect';
import { useModalDialog } from '../../hooks/useModalDialog';
import { leafName } from '../performanceBrowserModel';
import type { PerformancePackageEditor } from './usePerformancePackageEditor';

const SKIP_VALUE = '__skip__';

function entryId(entry: LegacyPerformanceEntry): string {
  return JSON.stringify([entry.kind, entry.key]);
}

function sourceValue(source: Live2DPerformanceSource): string {
  return JSON.stringify([source.identity.kind, source.identity.key]);
}

export function LegacyPerformanceUpgradeDialog({
  pkg,
  editor,
  onCancel,
  onUpgraded,
}: {
  pkg: LegacyPerformancePackage;
  editor: PerformancePackageEditor;
  onCancel: () => void;
  onUpgraded: (packageId: string) => void;
}) {
  const id = useId();
  const [name, setName] = useState(pkg.name);
  const [roleNames, setRoleNames] = useState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(pkg.roles.map(role => [role.id, role.defaultName])),
  );
  const [roleModels, setRoleModels] = useState<Readonly<Record<string, string>>>({});
  const [roleReads, setRoleReads] = useState<Readonly<Record<string, Live2DPerformanceReadResult>>>({});
  const [overrides, setOverrides] = useState<Readonly<Record<string, string>>>({});
  const [loadingRole, setLoadingRole] = useState<string | null>(null);
  const [upgrading, setUpgrading] = useState(false);
  const [error, setError] = useState('');
  const busy = upgrading || loadingRole !== null;
  const dialog = useModalDialog(() => { if (!busy) onCancel(); });

  const modelOptions = useMemo(() => {
    const options: { value: string; label: string; title?: string }[] = [];
    const seen = new Set<string>();
    for (const item of editor.sceneModels) {
      if (seen.has(item.model)) continue;
      seen.add(item.model);
      options.push({ value: item.model, label: item.label, title: item.model });
    }
    for (const value of editor.models.keys()) {
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: leafName(value), title: value });
    }
    for (const value of editor.recentModels) {
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: leafName(value), title: value });
    }
    return options;
  }, [editor.sceneModels, editor.models, editor.recentModels]);

  const roleMatches = useMemo(() => {
    const result = new Map<string, ReturnType<typeof matchLegacyRoleEntries>>();
    for (const role of pkg.roles) {
      const read = roleReads[role.id];
      if (read) result.set(role.id, matchLegacyRoleEntries(role, read));
    }
    return result;
  }, [pkg.roles, roleReads]);

  const summary = useMemo(() => {
    let selectedCount = 0;
    let unmatchedCount = 0;
    for (const role of pkg.roles) {
      const match = roleMatches.get(role.id);
      if (!match) continue;
      selectedCount += match.matched.length;
      for (const item of match.unmatched) {
        const chosen = overrides[`${role.id}:${entryId(item)}`];
        if (chosen && chosen !== SKIP_VALUE) selectedCount += 1;
        else unmatchedCount += 1;
      }
    }
    return { selectedCount, unmatchedCount };
  }, [pkg.roles, roleMatches, overrides]);

  const assignModel = async (roleId: string, modelPath: string, read?: Live2DPerformanceReadResult) => {
    if (!modelPath) return;
    setError('');
    editor.setError('');
    setLoadingRole(roleId);
    try {
      const resolved = read ?? (await editor.loadModel(modelPath, true))?.result;
      if (!resolved) return;
      setRoleModels(previous => ({ ...previous, [roleId]: modelPath }));
      setRoleReads(previous => ({ ...previous, [roleId]: resolved }));
      setOverrides(previous => {
        const next = { ...previous };
        for (const key of Object.keys(next)) {
          if (key.startsWith(`${roleId}:`)) delete next[key];
        }
        return next;
      });
    } finally {
      setLoadingRole(null);
    }
  };

  const browseModel = async (roleId: string) => {
    setError('');
    editor.setError('');
    setLoadingRole(roleId);
    try {
      const picked = await editor.pickModel();
      if (!picked) return;
      setRoleModels(previous => ({ ...previous, [roleId]: picked.model }));
      setRoleReads(previous => ({ ...previous, [roleId]: picked.result }));
      setOverrides(previous => {
        const next = { ...previous };
        for (const key of Object.keys(next)) {
          if (key.startsWith(`${roleId}:`)) delete next[key];
        }
        return next;
      });
    } finally {
      setLoadingRole(null);
    }
  };

  const submit = async () => {
    if (!editor.packages) return;
    setError('');
    let draft;
    try {
      draft = buildLegacyUpgradeDraft({
        pkg,
        name,
        roles: pkg.roles.map(role => {
          const model = roleModels[role.id];
          const match = roleMatches.get(role.id);
          if (!model || !match) return { roleName: roleNames[role.id] ?? role.defaultName, model: '', selections: [] };
          const sourceByValue = new Map(match.primarySources.map(source => [sourceValue(source), source] as const));
          const selections = match.matched.map(({ legacy, source }) => ({ source, description: legacy.description }));
          for (const legacy of match.unmatched) {
            const chosen = overrides[`${role.id}:${entryId(legacy)}`];
            if (!chosen || chosen === SKIP_VALUE) continue;
            const source = sourceByValue.get(chosen);
            if (source) selections.push({ source, description: legacy.description });
          }
          return { roleName: roleNames[role.id] ?? role.defaultName, model, selections };
        }),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return;
    }

    setUpgrading(true);
    try {
      await editor.packages.upgradeLegacyPackage({
        draft,
        sourceRoot: pkg.packageRoot,
        scope: pkg.scope,
        expectedVersion: pkg.version,
      });
      await editor.templates?.refresh();
      editor.refresh();
      onUpgraded(pkg.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUpgrading(false);
    }
  };

  return (
    <div className="performance-workbench__confirmation-overlay">
      <div
        ref={dialog}
        className="legacy-upgrade-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
      >
        <header className="legacy-upgrade-dialog__header">
          <div>
            <h2 id={`${id}-title`}>升级「{pkg.name}」</h2>
            <span>v{pkg.version} · ID: {pkg.id} · 原地覆盖为新动作包</span>
          </div>
          <label className="legacy-upgrade-dialog__pkg-name">
            <span>名称</span>
            <input
              aria-label="升级后的动作包名称"
              value={name}
              disabled={busy}
              onChange={event => setName(event.target.value)}
            />
          </label>
        </header>

        <div className="legacy-upgrade-dialog__body">
          {pkg.roles.map(role => {
            const selectedModel = roleModels[role.id] ?? '';
            const match = roleMatches.get(role.id);
            const matchedSources = new Set(match?.matched.map(item => sourceValue(item.source)) ?? []);
            const selectedOverrides = new Set(
              match?.unmatched
                .map(item => overrides[`${role.id}:${entryId(item)}`])
                .filter((value): value is string => Boolean(value && value !== SKIP_VALUE)) ?? [],
            );
            const isRoleLoading = loadingRole === role.id;
            return (
              <section key={role.id} className="legacy-upgrade-dialog__role">
                <div className="legacy-upgrade-dialog__role-bar">
                  <label className="legacy-upgrade-dialog__role-name">
                    <span>角色</span>
                    <input
                      aria-label={`角色名 ${role.id}`}
                      value={roleNames[role.id] ?? role.defaultName}
                      disabled={busy}
                      onChange={event => setRoleNames(previous => ({ ...previous, [role.id]: event.target.value }))}
                    />
                  </label>
                  <div className="legacy-upgrade-dialog__model-picker">
                    <FormSelect
                      aria-label={`选择 ${role.defaultName} 的来源模型`}
                      value={selectedModel}
                      disabled={busy}
                      options={modelOptions}
                      placeholder={isRoleLoading ? '正在读取模型…' : '选择来源模型'}
                      onChange={value => { void assignModel(role.id, value); }}
                    />
                    <button
                      className="btn"
                      type="button"
                      disabled={busy}
                      onClick={() => { void browseModel(role.id); }}
                    >
                      浏览模型…
                    </button>
                  </div>
                  <span className="legacy-upgrade-dialog__role-stat">
                    {match
                      ? `匹配 ${match.matched.length} / ${role.entries.length}`
                      : `${role.entries.length} 项待匹配`}
                  </span>
                </div>

                {match && match.unmatched.length > 0 && (
                  <div className="legacy-upgrade-dialog__unmatched">
                    {match.unmatched.map(legacy => {
                      const overrideKey = `${role.id}:${entryId(legacy)}`;
                      const currentValue = overrides[overrideKey] ?? SKIP_VALUE;
                      const candidates = match.primarySources
                        .filter(source => {
                          if (source.identity.kind !== legacy.kind) return false;
                          const value = sourceValue(source);
                          if (matchedSources.has(value)) return false;
                          return value === currentValue || !selectedOverrides.has(value);
                        })
                        .map(source => ({ value: sourceValue(source), label: source.identity.key }));
                      return (
                        <div key={overrideKey} className="legacy-upgrade-dialog__unmatched-row">
                          <span className="legacy-upgrade-dialog__kind">
                            {legacy.kind === 'motion' ? '动作' : '表情'}
                          </span>
                          <span className="legacy-upgrade-dialog__key" title={legacy.key}>
                            {legacy.key}
                          </span>
                          <FormSelect
                            aria-label={`处理未匹配项 ${legacy.key}`}
                            value={currentValue}
                            disabled={busy}
                            options={[{ value: SKIP_VALUE, label: '跳过' }, ...candidates]}
                            onChange={value => setOverrides(previous => ({ ...previous, [overrideKey]: value }))}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>

        <footer className="legacy-upgrade-dialog__footer">
          {(error || editor.error) ? (
            <span className="performance-workbench__error" role="alert">{error || editor.error}</span>
          ) : (
            <span className="legacy-upgrade-dialog__summary">
              {summary.selectedCount > 0
                ? `将打包 ${summary.selectedCount} 项${summary.unmatchedCount > 0 ? `，跳过 ${summary.unmatchedCount} 项` : ''}`
                : '为角色选择来源模型后即可升级'}
            </span>
          )}
          <button className="btn" type="button" disabled={busy} onClick={onCancel}>取消</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || summary.selectedCount === 0}
            onClick={() => { void submit(); }}
          >
            {upgrading ? '正在升级…' : '升级并保存'}
          </button>
        </footer>
      </div>
    </div>
  );
}
