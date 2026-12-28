import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { CompiledScene, CurrentSceneDocument } from '../../api/types/semantic-scene';
import { PerformanceSceneContext } from '../../services/live2d/PerformanceSceneContext';
import { useDocumentStore } from '../context/AppContext';
import type { ReadonlyDocumentStore } from '../store/DocumentStore';
import { buildSemanticTimelineReadModel, type SemanticTimelineReadModelItem } from './semanticTimelineReadModel';
import type { TimelineAction } from './semanticTimelineTypes';

export interface SemanticTimelineSnapshot {
  readonly document: CurrentSceneDocument | null;
  readonly compiled: CompiledScene | null;
  readonly performanceContext: PerformanceSceneContext | null;
  readonly items: SemanticTimelineReadModelItem[];
  readonly actions: TimelineAction[];
  readonly itemById: ReadonlyMap<string, SemanticTimelineReadModelItem>;
}

type SemanticTimelineSnapshotStore = Pick<ReadonlyDocumentStore, 'getCompiledSceneSnapshot'>
  & (Pick<ReadonlyDocumentStore, 'getCurrentSceneDocumentView'>
    | Pick<ReadonlyDocumentStore, 'getCurrentSceneDocumentSnapshot'>);

export function readSemanticTimelineSnapshot(
  store: SemanticTimelineSnapshotStore,
): SemanticTimelineSnapshot {
  // Current stores expose the stable view. The snapshot branch keeps older
  // read-only adapters working while they migrate to that interface.
  const document = 'getCurrentSceneDocumentView' in store
    ? store.getCurrentSceneDocumentView()
    : store.getCurrentSceneDocumentSnapshot();
  const compiled = store.getCompiledSceneSnapshot();
  const items = buildSemanticTimelineReadModel(document, compiled);
  return {
    document,
    compiled,
    performanceContext: document ? new PerformanceSceneContext(document) : null,
    items,
    actions: items.map((item) => item.displayAction),
    itemById: new Map(items.map((item) => [item.id, item])),
  };
}

/** The view owner reads once; descendants receive the same source and display snapshot. */
export function useSemanticTimelineSnapshot(provided?: SemanticTimelineSnapshot): SemanticTimelineSnapshot {
  const store = useDocumentStore();
  const subscribe = useCallback((listener: () => void) => provided
    ? () => {}
    : store.subscribe?.(listener) ?? (() => {}), [provided, store]);
  const getVersion = useCallback(() => provided ? 0 : store.version, [provided, store]);
  const version = useSyncExternalStore(subscribe, getVersion);
  return useMemo(() => {
    void version;
    return provided ?? readSemanticTimelineSnapshot(store);
  }, [provided, store, version]);
}
