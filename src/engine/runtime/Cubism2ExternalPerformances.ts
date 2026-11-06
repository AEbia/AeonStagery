import { loadLive2DEngineModule } from '../Live2DEngineBridge';
import type { Live2DPerformanceMetadata, PerformanceCompatibility, PreparedAssetRef } from './Live2DRuntimeContracts';

interface NativeExpressionManager {
  definitions: { name: string; file: string }[];
  expressions: unknown[];
  currentExpression?: unknown;
  stopAllExpressions?(): void;
  resetExpression?(): void;
  createExpression(data: object, definition?: object): unknown;
}
interface NativeMotionManager {
  definitions: Record<string, object[] | undefined>;
  motionGroups: Record<string, unknown[] | undefined>;
  settings: unknown;
  state?: { currentGroup?: string };
  stopAllMotions?(): void;
  expressionManager?: NativeExpressionManager;
  createMotion(bytes: ArrayBuffer, group: string, definition: object): unknown;
}

/** SDK-specific dynamic definitions stay inside the Cubism 2 adapter. */
export function installCubism2ExternalPerformances(model: object): void {
  const internal: unknown = Reflect.get(model, 'internalModel');
  if (!internal || typeof internal !== 'object') return;
  const manager = Reflect.get(internal, 'motionManager') as NativeMotionManager | undefined;
  if (!manager || typeof manager.createMotion !== 'function') return;
  // Vendor managers initially share these collections with model settings.
  manager.definitions = { ...manager.definitions };
  if (manager.expressionManager) manager.expressionManager.definitions = [...manager.expressionManager.definitions];
  const installed = new Map<string, { kind: 'motion' | 'expression'; index?: number }>();
  const unregister = (key: string) => {
    const entry = installed.get(key);
    if (!entry) return;
    if (entry.kind === 'motion') {
      if (manager.state?.currentGroup === key) manager.stopAllMotions?.();
      delete manager.definitions[key];
      delete manager.motionGroups[key];
    } else if (entry.index !== undefined && manager.expressionManager) {
      if (manager.expressionManager.currentExpression === manager.expressionManager.expressions[entry.index]) {
        manager.expressionManager.stopAllExpressions?.();
        manager.expressionManager.resetExpression?.();
      }
      // Keep indices stable for other live external expressions.
      manager.expressionManager.definitions[entry.index] = { name: '', file: '' };
      manager.expressionManager.expressions[entry.index] = undefined;
    }
    installed.delete(key);
  };
  const register = async (kind: 'motion' | 'expression', key: string, source: PreparedAssetRef, metadata?: Live2DPerformanceMetadata): Promise<PerformanceCompatibility> => {
    if (source.unavailable || !source.runtimeUri) throw new Error('External performance asset is unavailable');
    const response = await fetch(source.runtimeUri);
    if (!response.ok) throw new Error(`External performance HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    if (kind === 'motion') {
      const definition = { file: source.runtimeUri,
        ...(metadata?.fadeIn !== undefined ? { fade_in: metadata.fadeIn * 1000 } : {}),
        ...(metadata?.fadeOut !== undefined ? { fade_out: metadata.fadeOut * 1000 } : {}),
      };
      const motion = manager.createMotion(bytes, key, definition);
      if (!motion) throw new Error('Cubism 2 external motion could not be parsed');
      applyFades(motion, metadata);
      unregister(key);
      manager.definitions[key] = [definition];
      manager.motionGroups[key] = [motion];
      installed.set(key, { kind });
    } else {
      if (!manager.expressionManager) {
        const engine = await loadLive2DEngineModule();
        const factory: unknown = Reflect.get(engine, 'CubismLegacyExpressionManager');
        if (typeof factory !== 'function') throw new Error('Cubism 2 expression manager is unavailable');
        manager.expressionManager = Reflect.construct(factory, [manager.settings]) as NativeExpressionManager;
      }
      const expressions = manager.expressionManager;
      const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!json || typeof json !== 'object') throw new Error('Invalid Cubism 2 expression');
      const expression = expressions.createExpression(json);
      if (!expression) throw new Error('Cubism 2 external expression could not be parsed');
      applyFades(expression, metadata);
      unregister(key);
      const reusable = expressions.definitions.findIndex(entry => entry.name === '' && entry.file === '');
      const index = reusable < 0 ? expressions.definitions.length : reusable;
      expressions.definitions[index] = { name: key, file: source.runtimeUri };
      expressions.expressions[index] = expression;
      installed.set(key, { kind, index });
    }
    return { status: 'compatible', missingParameterIds: [], ignoredParameterIds: [], diagnostics: [] };
  };
  Reflect.set(model, 'registerExternalMotion', (key: string, source: PreparedAssetRef, metadata?: Live2DPerformanceMetadata) => register('motion', key, source, metadata));
  Reflect.set(model, 'registerExternalExpression', (key: string, source: PreparedAssetRef, metadata?: Live2DPerformanceMetadata) => register('expression', key, source, metadata));
  Reflect.set(model, 'unregisterExternalPerformance', unregister);
}

function applyFades(value: unknown, metadata?: Live2DPerformanceMetadata): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, seconds] of [['setFadeIn', metadata?.fadeIn], ['setFadeOut', metadata?.fadeOut]] as const) {
    const setter: unknown = Reflect.get(value, key);
    if (typeof setter === 'function' && seconds !== undefined && seconds >= 0) Reflect.apply(setter, value, [seconds * 1000]);
  }
}
