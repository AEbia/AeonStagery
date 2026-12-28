import { useMemo } from 'react';
import type { DialogueCompanion } from '../../../../api/types/semantic-scene';
import type { PerformanceSceneContext } from '../../../../services/live2d/PerformanceSceneContext';
import type { TimelineScene } from '../../semanticTimelineTypes';
import { characterPerformanceMotionKey } from '../dialogueCompanionModel';
import { buildPerformanceResourcePatch, Live2DResourceSelect } from '../Live2DResourceSelect';
import { useCharacterModelData } from '../useModelData';

interface CompanionPerformancePickersProps {
  companion: Extract<DialogueCompanion, { type: 'characterPerformance' }>;
  parentStatementId: string;
  context: PerformanceSceneContext | null;
  sceneData: TimelineScene;
  onChange: (key: string, value: unknown) => void;
}

export function CompanionPerformancePickers({
  companion, parentStatementId, context, sceneData, onChange,
}: CompanionPerformancePickersProps) {
  const resolved = useMemo(
    () => context?.resolve({ kind: 'companion', statementId: parentStatementId, companionId: companion.id }),
    [context, parentStatementId, companion.id],
  );
  const charId = resolved?.ok ? resolved.value.characterId : undefined;
  const modelPath = resolved?.ok ? resolved.value.model : undefined;
  const character = sceneData.meta.characters?.find((item) => item.id === charId);
  const locator = useMemo(() => ({ kind: 'companion' as const, statementId: parentStatementId, companionId: companion.id }), [parentStatementId, companion.id]);
  const { performanceCatalog } = useCharacterModelData(context, locator);
  const isCustomMotion = typeof companion.params.motion === 'object' && companion.params.motion?.kind === 'custom';

  return (
    <div className="inspector-grid companion-performance-pickers">
      {isCustomMotion ? (
        <div className="inspector-row">
          <span className="inspector-label">动作</span>
          <span className="inspector-label">自定义动作（选中伴随语句以编辑）</span>
        </div>
      ) : (
        <Live2DResourceSelect
          kind="motion"
          label="动作"
          value={characterPerformanceMotionKey(companion.params.motion) || ''}
          performanceCatalog={performanceCatalog}
          charId={charId} character={character} modelPath={modelPath}
          placeholder="选择动作..." clearable clearLabel="（无动作）"
          onChange={(key) => {
            const patch = buildPerformanceResourcePatch(companion.params, 'motion', key);
            onChange('motion', patch.motion);
          }}
        />
      )}
      <Live2DResourceSelect
        kind="expression"
        label="表情"
        value={companion.params.expression || ''}
        performanceCatalog={performanceCatalog}
        charId={charId} character={character} modelPath={modelPath}
        placeholder="选择表情..." clearable clearLabel="（无表情）"
        onChange={(key) => {
          const patch = buildPerformanceResourcePatch(companion.params, 'expression', key);
          onChange('expression', patch.expression);
        }}
      />
    </div>
  );
}
