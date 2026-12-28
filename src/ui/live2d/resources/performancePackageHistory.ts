import type { PerformancePackageDraft, PerformancePackageDraftEntry } from '../../../services/live2d/PerformancePackageAuthoring';

type Change<T> = { readonly before: T; readonly after: T };
interface PackageEdit {
  readonly name?: Change<string>;
  readonly roles?: Change<PerformancePackageDraft['roles']>;
  readonly entries: readonly Change<PerformancePackageDraftEntry | undefined>[];
  readonly order?: Change<readonly string[]>;
  readonly retainedItems: number;
}
export interface PackageDraftHistory {
  readonly value: PerformancePackageDraft;
  readonly baseline: PerformancePackageDraft;
  readonly dirty: boolean;
  readonly past: readonly PackageEdit[];
  readonly future: readonly PackageEdit[];
  readonly edit?: { readonly key: string; readonly time: number };
}

const MAX_STEPS = 50;
// Bound retained entry/role references and ordering IDs as well as step count.
// A single larger operation remains undoable, but evicts all older history.
const MAX_RETAINED_ITEMS = 50_000;
const sameList = <T>(a: readonly T[], b: readonly T[], equal: (a: T, b: T) => boolean = Object.is) =>
  a === b || a.length === b.length && a.every((value, index) => equal(value, b[index]));
const sameRole = (a: object, b: object) => a === b || (
  Object.keys(a).length === Object.keys(b).length
  && Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && Reflect.get(b, key) === value)
);
function sameEntry(a: PerformancePackageDraftEntry | undefined, b: PerformancePackageDraftEntry | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.id !== b.id || a.kind !== b.kind || a.sourceKey !== b.sourceKey || a.owner !== b.owner || a.description !== b.description) return false;
  return a.source === b.source || (a.source.kind === 'package' && b.source.kind === 'package'
    ? a.source.entryId === b.source.entryId
    : a.source.kind === 'model' && b.source.kind === 'model' && a.source.model === b.source.model && a.source.resourceId === b.source.resourceId);
}
export const samePackageDraft = (a: PerformancePackageDraft, b: PerformancePackageDraft): boolean => a === b || (
  a.id === b.id && a.name === b.name && a.baseManifest === b.baseManifest
  && sameList(a.roles, b.roles, sameRole) && sameList(a.entries, b.entries, sameEntry)
);
export const freshPackageDraft = (value: PerformancePackageDraft): PackageDraftHistory => ({ value, baseline: value, dirty: false, past: [], future: [] });

function finishEdit(edit: Omit<PackageEdit, 'retainedItems'>): PackageEdit | undefined {
  const entries = edit.entries.filter(item => !sameEntry(item.before, item.after));
  const name = edit.name?.before !== edit.name?.after ? edit.name : undefined;
  const roles = edit.roles && !sameList(edit.roles.before, edit.roles.after, sameRole) ? edit.roles : undefined;
  const order = edit.order && !sameList(edit.order.before, edit.order.after) ? edit.order : undefined;
  if (!entries.length && !name && !roles && !order) return undefined;
  return { name, roles, order, entries, retainedItems:
    entries.reduce((count, item) => count + Number(!!item.before) + Number(!!item.after), 0)
    + (roles ? roles.before.length + roles.after.length : 0)
    + (order ? order.before.length + order.after.length : 0),
  };
}
function difference(before: PerformancePackageDraft, after: PerformancePackageDraft): PackageEdit | undefined {
  const entries: Change<PerformancePackageDraftEntry | undefined>[] = [];
  const sameOrder = before.entries === after.entries || before.entries.length === after.entries.length && before.entries.every((entry, i) => entry.id === after.entries[i].id);
  if (before.entries !== after.entries && sameOrder) {
    for (let i = 0; i < before.entries.length; i++) {
      if (!sameEntry(before.entries[i], after.entries[i])) entries.push({ before: before.entries[i], after: after.entries[i] });
    }
  } else if (!sameOrder) {
    const remaining = new Map(before.entries.map(entry => [entry.id, entry]));
    for (const entry of after.entries) {
      const previous = remaining.get(entry.id);
      if (!sameEntry(previous, entry)) entries.push({ before: previous, after: entry });
      remaining.delete(entry.id);
    }
    for (const entry of remaining.values()) entries.push({ before: entry, after: undefined });
  }
  return finishEdit({ name: { before: before.name, after: after.name }, roles: { before: before.roles, after: after.roles }, entries,
    order: sameOrder ? undefined : { before: before.entries.map(entry => entry.id), after: after.entries.map(entry => entry.id) },
  });
}
function mergeEdits(first: PackageEdit, last: PackageEdit): PackageEdit | undefined {
  const entries = new Map(first.entries.map(item => [(item.before ?? item.after)!.id, item]));
  for (const item of last.entries) {
    const id = (item.before ?? item.after)!.id;
    const previous = entries.get(id);
    entries.set(id, { before: previous ? previous.before : item.before, after: item.after });
  }
  const merge = <T>(a: Change<T> | undefined, b: Change<T> | undefined) => a && b ? { before: a.before, after: b.after } : a ?? b;
  return finishEdit({ name: merge(first.name, last.name), roles: merge(first.roles, last.roles), order: merge(first.order, last.order), entries: [...entries.values()] });
}
function boundedHistory(edits: readonly PackageEdit[]): readonly PackageEdit[] {
  let retained = 0;
  let start = edits.length;
  while (start > 0 && edits.length - start < MAX_STEPS) {
    const next = edits[start - 1].retainedItems;
    if (start < edits.length && retained + next > MAX_RETAINED_ITEMS) break;
    retained += next; start--;
  }
  return edits.slice(start);
}
export function updatePackageDraft(history: PackageDraftHistory, value: PerformancePackageDraft, key?: string, time = Date.now()): PackageDraftHistory {
  const change = difference(history.value, value);
  if (!change) return history;
  const last = history.past.at(-1);
  const coalesce = !!last && !!key && history.edit?.key === key && time - history.edit.time < 1000;
  const merged = coalesce ? mergeEdits(last, change) : change;
  const past = coalesce ? history.past.slice(0, -1) : history.past;
  return { ...history, value, dirty: !samePackageDraft(value, history.baseline),
    past: boundedHistory(merged ? [...past, merged] : past), future: [], edit: key && merged ? { key, time } : undefined };
}
export function travelPackageDraft(history: PackageDraftHistory, direction: 'past' | 'future'): PackageDraftHistory {
  const change = history[direction].at(-1);
  if (!change) return history;
  const side = direction === 'past' ? 'before' : 'after';
  const replacements = new Map(change.entries.map(item => [(item.before ?? item.after)!.id, item[side]]));
  let entries = history.value.entries;
  if (change.order) {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    for (const [id, entry] of replacements) { if (entry) byId.set(id, entry); else byId.delete(id); }
    entries = change.order[side].map(id => byId.get(id)!);
  } else if (replacements.size) entries = entries.map(entry => replacements.get(entry.id) ?? entry);
  const value = { ...history.value, name: change.name?.[side] ?? history.value.name, roles: change.roles?.[side] ?? history.value.roles, entries };
  return { ...history, value, dirty: !samePackageDraft(value, history.baseline), edit: undefined,
    past: direction === 'past' ? history.past.slice(0, -1) : [...history.past, change],
    future: direction === 'future' ? history.future.slice(0, -1) : [...history.future, change] };
}
