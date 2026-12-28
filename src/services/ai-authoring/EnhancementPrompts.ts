import type { AiProseStage } from '../../api/types/ai-prose-authoring';
import type { SemanticSceneLineViewV1 } from '../../api/types/semantic-scene-patch';
import type { ScopedPerformanceCapabilityCatalog, ScopedPerformanceCapabilityGroup } from './ScopedPerformanceCapabilities';
import type { ScopedPerformanceResource } from './ModelCapabilityPort';
import type { CinematicCapabilityCatalogV1 } from './CinematicCapabilityCatalog';
import { AI_PROSE_JSON_CONTRACTS, type AiProsePrompt } from './AiProsePrompts';

export const MAX_ENHANCEMENT_CAPABILITY_CATALOG_BYTES = 24_576;

function withContract(stage: AiProseStage, instruction: string): string {
  return [
    `你是 ${stage} 阶段模型。`,
    instruction,
    AI_PROSE_JSON_CONTRACTS[stage],
    '无论 JSON Output 能力是否启用，都必须遵守上述完整契约。',
  ].join('\n');
}

const PERFORMANCE_SYSTEM_RULES = [
  '你是表演指导处理器：只补全表演，不改文案、duration、进退场、camera、lighting、visual、背景、audio 或 graphic。',
  '只修改 access=writable 的核心行；只能在当前故事段核心时间范围内插入。',
  '优先补全对白已有的 $speaker characterPerformance 占位（空 motion 可填）。',
  '已有非空表演字段是约束，不能覆盖或删除；只能填缺失/空字符串字段。',
  '听者反应必须有叙事动机，不机械全覆盖；无对白归属的独立动作才用 root characterPerformance。',
  'characterTransform 只能作为 root；characterPerformance 可作为 root 或 dialogue companion。',
  '禁止 delete/move/reorder 与 family replacement。',
  '能力组的 lines 标出适用行；ranges 是按 (time, statementOrder, companionOrder) 排序的左闭右开区间，插入动作按其位置选组。同名 key 的说明仅属于所在模型组，禁止跨组借用。',
  '优先选用带说明的条目（尤其是 source="package" 的动作包条目）；motion/expression 只能使用当前位置能力组中的实际 keys，未配置模型时可补 lookAt/blink/transform，不能编造 motion/expression。',
].join('\n');

const CINEMATIC_SYSTEM_RULES = [
  '你是电影感处理器：只修改 camera、lighting、visualStyle。',
  '可覆盖、删除或移动已有电影感内容；不要修改文案、表演、进退场、背景、audio 或 graphic。',
  '只修改 access=writable 的核心行；插入与 move 的时间必须落在核心区间。',
  'dialogue companion 仅允许 camera 与 visualStyle；lighting 只能是 root。',
  '禁止 family replacement 与 reorderCompanions。',
  '只使用能力目录中的合法 targets、presets、recipe 与枚举；避免相邻段重复运镜或遗漏 reset。',
  '禁止新建 filterAdd/filterChange/filterReset（镜头滤镜已废弃，仅保留历史兼容）。',
  '运镜安全原则：背景按舞台铺满（scale≈1）时，zoom 不放大（≈1）的位置平移（move/path/focus 的 position 位移）会露出背景范围外的黑边；zoom=1 时不要做位置平移，需要平移必须配合放大 zoom（focus/push 优先）或依赖更大的背景覆盖。',
].join('\n');

function resourcePriority(resource: ScopedPerformanceResource): number {
  const described = Boolean(resource.description?.trim());
  const isPackage = resource.source === 'package';
  if (described && isPackage) return 0;
  if (described) return 1;
  if (isPackage) return 2;
  return 3;
}

function sortResourcesByPriority(resources: readonly ScopedPerformanceResource[]): ScopedPerformanceResource[] {
  return [...resources].sort((left, right) => resourcePriority(left) - resourcePriority(right));
}

/** Bound prompt catalog serialization so large models/packages prioritize described entries within budget. */
export function serializeScopedPerformanceCatalogForPrompt(
  catalog: ScopedPerformanceCapabilityCatalog,
  maxBytes = MAX_ENHANCEMENT_CAPABILITY_CATALOG_BYTES,
): string {
  const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
  const full = JSON.stringify(catalog);
  if (byteLength(full) <= maxBytes) return full;

  type BoundedGroup = Omit<ScopedPerformanceCapabilityGroup, 'motions' | 'expressions'> & {
    motions: ScopedPerformanceResource[];
    expressions: ScopedPerformanceResource[];
    omittedMotions?: number;
    omittedExpressions?: number;
  };
  const groups: BoundedGroup[] = catalog.groups.map(group => ({
    characterId: group.characterId,
    name: group.name,
    model: group.model,
    status: group.status,
    fieldLevelDegrade: group.fieldLevelDegrade,
    lines: group.lines,
    ranges: group.ranges,
    motions: [],
    expressions: [],
    ...(group.motions.length ? { omittedMotions: group.motions.length } : {}),
    ...(group.expressions.length ? { omittedExpressions: group.expressions.length } : {}),
  }));
  const bounded = {
    version: catalog.version,
    revision: catalog.revision,
    truncated: true,
    groups,
    lookAtTargets: catalog.lookAtTargets,
    reactionTargets: catalog.reactionTargets,
    diagnostics: catalog.diagnostics.slice(0, 10).map(item => ({
      code: item.code.slice(0, 120),
      message: item.message.slice(0, 200),
    })),
  };

  type Queue = {
    readonly group: BoundedGroup;
    readonly field: 'motions' | 'expressions';
    readonly omittedField: 'omittedMotions' | 'omittedExpressions';
    readonly items: ScopedPerformanceResource[];
    index: number;
  };
  const queues: Queue[] = [];
  catalog.groups.forEach((sourceGroup, index) => {
    const targetGroup = groups[index];
    if (sourceGroup.motions.length) {
      queues.push({
        group: targetGroup,
        field: 'motions',
        omittedField: 'omittedMotions',
        items: sortResourcesByPriority(sourceGroup.motions),
        index: 0,
      });
    }
    if (sourceGroup.expressions.length) {
      queues.push({
        group: targetGroup,
        field: 'expressions',
        omittedField: 'omittedExpressions',
        items: sortResourcesByPriority(sourceGroup.expressions),
        index: 0,
      });
    }
  });

  // Allocate budget fairly across groups, filling higher-priority tiers first.
  let currentBytes = byteLength(JSON.stringify(bounded));
  for (let tier = 0; tier <= 3; tier += 1) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const queue of queues) {
        if (queue.index >= queue.items.length) continue;
        const next = queue.items[queue.index];
        if (resourcePriority(next) !== tier) continue;
        const estimatedDelta = byteLength(JSON.stringify(next)) + 1;
        if (currentBytes + estimatedDelta > maxBytes) continue;
        queue.group[queue.field].push(next);
        const remaining = queue.items.length - (queue.index + 1);
        if (remaining > 0) queue.group[queue.omittedField] = remaining;
        else delete queue.group[queue.omittedField];
        const actualBytes = byteLength(JSON.stringify(bounded));
        if (actualBytes > maxBytes) {
          queue.group[queue.field].pop();
          queue.group[queue.omittedField] = queue.items.length - queue.index;
          continue;
        }
        queue.index += 1;
        currentBytes = actualBytes;
        progressed = true;
      }
    }
  }

  return JSON.stringify(bounded);
}

export function buildPerformanceEnhancementPrompt(input: {
  readonly storyText: string;
  readonly lineView: SemanticSceneLineViewV1;
  readonly catalog: ScopedPerformanceCapabilityCatalog;
  readonly unitKey: string;
}): AiProsePrompt {
  return {
    systemPrompt: withContract('acting', PERFORMANCE_SYSTEM_RULES),
    userPrompt: [
      `处理单元：${input.unitKey}`,
      '',
      '故事段文本（含 [Line:n] 标签，与行视图 line 对应）：',
      input.storyText,
      '',
      '精简行视图（寻址与现有约束；长正文可能已省略）：',
      JSON.stringify(input.lineView),
      '',
      '表演能力目录（按角色、确切模型及适用行/位置区间分组）：',
      serializeScopedPerformanceCatalogForPrompt(input.catalog),
    ].join('\n'),
  };
}

export function buildCinematicEnhancementPrompt(input: {
  readonly storyText: string;
  readonly lineView: SemanticSceneLineViewV1;
  readonly catalog: CinematicCapabilityCatalogV1;
  readonly unitKey: string;
}): AiProsePrompt {
  return {
    systemPrompt: withContract('cinematic', CINEMATIC_SYSTEM_RULES),
    userPrompt: [
      `处理单元：${input.unitKey}`,
      '',
      '故事段文本（含 [Line:n] 标签，与行视图 line 对应）：',
      input.storyText,
      '',
      '精简电影感行视图：',
      JSON.stringify(input.lineView),
      '',
      '电影感能力目录与段首状态：',
      JSON.stringify(input.catalog),
    ].join('\n'),
  };
}
