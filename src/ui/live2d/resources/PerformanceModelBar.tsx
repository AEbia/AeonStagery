import { assertStablePerformanceReference } from '../../../services/live2d/PerformanceAnnotations';
import { FormSelect } from '../../FormSelect';
import type { PerformanceResourceData } from './usePerformanceResourceData';

export function PerformanceModelBar({ data, busy, run }: {
  data: PerformanceResourceData; busy: boolean; run: (action: () => Promise<unknown>, message?: string) => Promise<void>;
}) {
  const { model, modelOptions, session, project } = data;
  const owners = [...new Set(session?.manifests.flatMap(manifest => manifest.performanceResources?.entries.flatMap(entry => entry.owner ? [entry.owner] : []) ?? []) ?? [])];
  let stableModel = true;
  try { assertStablePerformanceReference(model); } catch { stableModel = false; }
  const owner = session?.state.modelOwners[model] ?? '';
  return <div className="performance-library__model-bar">
    <label>模型<FormSelect aria-label="角色模型" value={model} options={modelOptions} onChange={data.setModel} /></label>
    <label>使用动作包中的角色<FormSelect aria-label="默认动作角色" value={owner} placeholder="选择角色"
      options={[...(owner && !owners.includes(owner) ? [{ value: owner, label: owner }] : []), ...owners.map(value => ({ value, label: value }))]}
      disabled={!project || !stableModel || busy || data.loading || !owners.length}
      onChange={value => void run(() => data.packages!.bindModelOwner(model, value), '默认动作角色已保存')} /></label>
    <p className="performance-library__hint">模型路径 <code>{model}</code></p>
    {!stableModel && <p className="performance-library__hint">将模型加入项目或外部素材库后可设置默认角色。</p>}
  </div>;
}
