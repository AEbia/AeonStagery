import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { PerformanceDescriptionEditor, resolveDescriptionTarget, type DescriptionTarget } from '../../../services/live2d/PerformanceDescriptionEditing';
import type { PerformanceItem } from '../performanceBrowserModel';
import type { PerformanceResourceData } from './usePerformanceResourceData';

export interface DescriptionDraft {
  text: string;
  baseline: string;
  status: 'idle' | 'saving' | 'saved' | 'error';
  error?: string;
}
interface PendingDraft extends DescriptionDraft {
  target: DescriptionTarget;
  sequence: number;
  submitted?: string;
  pending?: Promise<boolean>;
}
export function usePerformanceDescriptionEditing(data: PerformanceResourceData, onDirtyChange?: (dirty: boolean) => void) {
  const editor = useMemo(() => data.packages && data.services?.templatePerformanceProfiles
    ? new PerformanceDescriptionEditor(data.packages, data.services.templatePerformanceProfiles) : null,
  [data.packages, data.services?.templatePerformanceProfiles]);
  const drafts = useRef(new Map<string, PendingDraft>());
  const [revision, redraw] = useReducer((value: number) => value + 1, 0);
  const targetFor = useCallback((item: PerformanceItem) => data.session ? resolveDescriptionTarget(item, data.session) : null, [data.session]);
  const initial = (item: PerformanceItem): DescriptionDraft => {
    const text = item.descriptionScope === 'template' ? '' : item.description ?? '';
    return { text, baseline: text, status: 'idle' };
  };
  const get = (item: PerformanceItem): DescriptionDraft => {
    const target = targetFor(item);
    return (target && drafts.current.get(JSON.stringify(target))) || initial(item);
  };
  const ensure = (item: PerformanceItem) => {
    const target = targetFor(item);
    if (!target || !editor || !data.project) return null;
    const id = JSON.stringify(target);
    let draft = drafts.current.get(id);
    if (!draft) { draft = { ...initial(item), target, sequence: 0 }; drafts.current.set(id, draft); }
    return draft;
  };
  const commit = useCallback((draft: PendingDraft): Promise<boolean> => {
    if (!editor) return Promise.resolve(false);
    const text = draft.text.trim();
    if (draft.pending && draft.submitted === text) return draft.pending;
    if (!draft.pending && draft.baseline === text && draft.status !== 'error') return Promise.resolve(true);
    const sequence = ++draft.sequence;
    draft.submitted = text; draft.status = 'saving'; draft.error = undefined; redraw();
    const pending = editor.write(draft.target, text).then(() => {
      draft.baseline = text;
      if (sequence === draft.sequence) {
        draft.pending = undefined;
        draft.status = draft.text.trim() === text ? 'saved' : 'idle';
      }
      redraw(); data.refresh(); return true;
    }, (cause: unknown) => {
      if (sequence === draft.sequence) {
        draft.pending = undefined; draft.status = 'error';
        draft.error = cause instanceof Error ? cause.message : String(cause);
      }
      redraw(); return false;
    });
    draft.pending = pending;
    return pending;
  }, [editor, data.refresh]);
  const flush = useRef(() => {});
  flush.current = () => { for (const draft of drafts.current.values()) void commit(draft); };
  useEffect(() => () => flush.current(), []);
  const failed = [...drafts.current.values()].some(draft => draft.status === 'error');
  useEffect(() => { onDirtyChange?.(failed); }, [failed, onDirtyChange, revision]);
  return {
    get,
    flush: () => flush.current(),
    canEdit: (item: PerformanceItem) => !!(editor && data.project && targetFor(item)),
    change: (item: PerformanceItem, text: string) => { const draft = ensure(item); if (draft) { draft.text = text; redraw(); } },
    reset: (item: PerformanceItem) => { const draft = ensure(item); if (draft) { draft.text = draft.baseline; draft.status = 'idle'; draft.error = undefined; redraw(); } },
    save: (item: PerformanceItem) => { const draft = ensure(item); return draft ? commit(draft) : Promise.resolve(false); },
  };
}
export type PerformanceDescriptionEditing = ReturnType<typeof usePerformanceDescriptionEditing>;
