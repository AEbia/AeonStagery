// Resource-motion / expression pickers for playMotion + characterPerformance actions.
import React from 'react';
import { buildPerformanceResourcePatch, Live2DResourceSelect } from '../Live2DResourceSelect';
import { resolveCharacterPerformanceTargetCharId } from '../../characterPerformancePresentation';
import { characterPerformanceMotionKey } from '../dialogueCompanionModel';
export { resolveCharacterModelHints } from '../Live2DResourceSelect';
import type { InspectorParamContext, ParamControlBase } from './context';

function applyPerformancePatch(
  ctx: InspectorParamContext,
  kind: 'motion' | 'expression',
  nextKey: string,
): void {
  const patch = buildPerformanceResourcePatch(ctx.sourceParams, kind, nextKey);
  const entries = Object.entries(patch);
  if (ctx.action.semanticType === 'characterPerformance' && entries.length > 1) {
    const nextParams = { ...ctx.sourceParams };
    for (const [paramKey, paramValue] of entries) {
      if (paramValue === undefined) delete nextParams[paramKey];
      else nextParams[paramKey] = paramValue;
    }
    ctx.replaceSourceParams(ctx.actionId, nextParams);
    return;
  }
  ctx.updateAuthoringParam(kind, patch[kind]);
}

export function resolveMotionPickerParam(ctx: InspectorParamContext, key: string, base: ParamControlBase): React.ReactNode | undefined {
  const { val } = base;

  if ((ctx.actionType === 'playMotion' || ctx.action.semanticType === 'characterPerformance') && key === 'motion') {
    if (ctx.customMotionValue) return null;
    const charId = ctx.actionParams.id || resolveCharacterPerformanceTargetCharId(ctx.action, ctx.performanceTargetSpeakerId);
    const charMeta = ctx.sceneData.meta.characters?.find(c => c.id === charId);
    const motionValue = characterPerformanceMotionKey(ctx.actionParams.motion) || '';

    return (
      <Live2DResourceSelect
        key={key}
        kind="motion"
        label={base.label}
        value={motionValue}
        performanceCatalog={ctx.performanceCatalog}
        charId={charId}
        character={charMeta}
        modelPath={ctx.targetModelPath}
        placeholder="选择动作..."
        dataTestId={base.paramTestId}
        clearable
        clearLabel="（无动作）"
        onChange={(newVal) => applyPerformancePatch(ctx, 'motion', newVal)}
      />
    );
  }

  if ((ctx.actionType === 'setExpression' || ctx.action.semanticType === 'characterPerformance') && key === 'expression') {
    const charId = ctx.actionParams.id || resolveCharacterPerformanceTargetCharId(ctx.action, ctx.performanceTargetSpeakerId);
    const charMeta = ctx.sceneData.meta.characters?.find(c => c.id === charId);

    return (
      <Live2DResourceSelect
        key={key}
        kind="expression"
        label={base.label}
        value={val || ''}
        performanceCatalog={ctx.performanceCatalog}
        charId={charId}
        character={charMeta}
        modelPath={ctx.targetModelPath}
        placeholder="选择表情..."
        dataTestId={base.paramTestId}
        clearable
        clearLabel="（无表情）"
        onChange={(newVal) => applyPerformancePatch(ctx, 'expression', newVal)}
      />
    );
  }

  return undefined;
}
