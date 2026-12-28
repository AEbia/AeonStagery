import { describe, expect, it } from 'vitest';
import type { PerformancePackageDraft } from '../services/live2d/PerformancePackageAuthoring';
import { freshPackageDraft, travelPackageDraft, updatePackageDraft } from '../ui/live2d/resources/performancePackageHistory';

const draft = (count = 3): PerformancePackageDraft => ({ id: 'test', name: 'Test', roles: [{ name: 'haru' }], entries: Array.from({ length: count }, (_, i) => ({
  id: `entry.${i}`, kind: 'motion', owner: 'haru', sourceKey: `haru/motion${i}`, source: { kind: 'package', entryId: `entry.${i}` },
})) });

describe('package draft history', () => {
  it('round-trips mixed collection, description, role and ordering edits without changing entry identity', () => {
    const original = draft();
    const removed = { ...original, entries: [original.entries[2], original.entries[0]] };
    const renamed = { ...removed, name: 'Daily', roles: [{ name: '春日' }], entries: removed.entries.map(entry => ({ ...entry, owner: '春日' })) };
    const described = { ...renamed, entries: renamed.entries.map((entry, index) => index === 0 ? { ...entry, description: '挥手' } : entry) };
    let history = freshPackageDraft(original);
    for (const value of [removed, renamed, described]) history = updatePackageDraft(history, value);
    for (const value of [renamed, removed, original]) {
      history = travelPackageDraft(history, 'past');
      expect(history.value).toEqual(value);
    }
    expect(history.dirty).toBe(false);
    for (const value of [removed, renamed, described]) {
      history = travelPackageDraft(history, 'future');
      expect(history.value).toEqual(value);
    }
    expect(history.value.entries.map(entry => entry.source)).toEqual([original.entries[2].source, original.entries[0].source]);
    expect(history.dirty).toBe(true);
  });

  it('does not merge a cancelled typing burst into the preceding operation', () => {
    const original = draft();
    let history = updatePackageDraft(freshPackageDraft(original), { ...original, entries: original.entries.slice(1) });
    const collected = history.value;
    history = updatePackageDraft(history, { ...history.value, name: 'Rename' }, 'name', 100);
    history = updatePackageDraft(history, { ...history.value, name: original.name }, 'name', 200);
    history = updatePackageDraft(history, { ...history.value, name: 'Again' }, 'name', 300);
    history = travelPackageDraft(history, 'past');
    expect(history.value).toEqual(collected);
    history = travelPackageDraft(history, 'past');
    expect(history.value).toEqual(original);
    expect(history.dirty).toBe(false);
    history = updatePackageDraft(history, { ...original, name: 'New branch' });
    expect(history.future).toHaveLength(0);
  });

  it('retains only changed entries for 50 individual edits in a 7000-entry package', () => {
    const original = draft(7000);
    let history = freshPackageDraft(original);
    for (let i = 0; i < 50; i++) history = updatePackageDraft(history, { ...history.value,
      entries: history.value.entries.map((entry, index) => index === i ? { ...entry, description: `Meaning ${i}` } : entry),
    });
    expect(history.past).toHaveLength(50);
    expect(history.past.reduce((total, edit) => total + edit.retainedItems, 0)).toBe(100);
    for (let i = 0; i < 50; i++) history = travelPackageDraft(history, 'past');
    expect(history.dirty).toBe(false);
    expect(history.value).toEqual(original);
    expect(history.value.entries.every((entry, index) => entry === original.entries[index])).toBe(true);
  });

  it('evicts older bulk changes by retained size and keeps undo/redo valid after eviction', () => {
    let history = freshPackageDraft(draft(7000));
    for (let i = 0; i < 50; i++) history = updatePackageDraft(history, { ...history.value,
      roles: [{ name: `role${i}` }], entries: history.value.entries.map(entry => ({ ...entry, owner: `role${i}` })),
    });
    expect(history.past.length).toBeLessThan(50);
    expect(history.past.reduce((total, edit) => total + edit.retainedItems, 0)).toBeLessThanOrEqual(50_000);
    const final = history.value;
    const count = history.past.length;
    for (let i = 0; i < count; i++) history = travelPackageDraft(history, 'past');
    expect(history.dirty).toBe(true);
    expect(history.value.entries.every(entry => entry.owner === `role${49 - count}`)).toBe(true);
    for (let i = 0; i < count; i++) history = travelPackageDraft(history, 'future');
    expect(history.value).toEqual(final);
  });

  it('keeps one oversized collection reversible without retaining earlier steps', () => {
    const original = draft(0);
    const renamed = { ...original, name: 'Collected' };
    let history = updatePackageDraft(freshPackageDraft(original), renamed);
    history = updatePackageDraft(history, { ...renamed, entries: draft(30000).entries });
    expect(history.past).toHaveLength(1);
    expect(history.value.entries).toHaveLength(30000);
    history = travelPackageDraft(history, 'past');
    expect(history.value).toEqual(renamed);
    history = travelPackageDraft(history, 'future');
    expect(history.value.entries).toHaveLength(30000);
  });

  it('preserves extension metadata and ignores an unchanged draft without clearing redo', () => {
    const original = { ...draft(), roles: [{ name: 'haru', extension: { label: 'original' } }] };
    let history = freshPackageDraft(original);
    history = updatePackageDraft(history, { ...original, roles: [{ ...original.roles[0], name: 'new' }] });
    history = travelPackageDraft(history, 'past');
    expect(history.value.roles).toEqual(original.roles);
    expect(updatePackageDraft(history, { ...history.value, entries: [...history.value.entries] })).toBe(history);
    expect(history.future).toHaveLength(1);
  });
});
