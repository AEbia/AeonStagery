/** @vitest-environment jsdom */
import { readFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PerformanceCatalogSnapshot } from '../services/live2d/Live2DPerformanceCatalog';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { Live2DResourceSelect } from '../ui/timeline/inspector/Live2DResourceSelect';
import { matchPerformanceOwner, performanceItems } from '../ui/live2d/performanceBrowserModel';
import { performanceSections } from '../ui/live2d/performanceNavigation';
import type { InspectorPerformanceCatalog } from '../ui/timeline/inspector/useModelData';

vi.mock('../ui/context/AppContext', () => ({ useOptionalApp: () => null }));
afterEach(cleanup);
const model = '/library/group/alice/live_01/model.model3.json';
function fixture(): PerformanceCatalogSnapshot {
  const keys = ['alice', 'beatrice'].flatMap(owner => ['angry01', 'smile02'].flatMap(intent => ['C', 'L', 'R'].flatMap(direction =>
    ['casual_spring_01', 'casual_spring_01_glasses', 'live_01', 'roomwear_01', 'school_summer_hs_1st', 'school_winter_hs_1st'].map(outfit => `group/${owner}/mtn_${intent}_${direction}_${outfit}`))));
  const entries = keys.map(key => ({ identity: { model, kind: 'motion' as const, key }, modelSource: { model, resolvedPath: model, runtimeFamily: 'cubism3-plus' as const, declaration: {}, composition: [] }, declarations: [], annotations: [], status: 'selectable' as const }));
  return { revision: 'test', status: 'ready', position: { ok: true, value: { characterId: 'alice', model, time: 0, statementOrder: 0, companionOrder: 0 } }, entries, reads: [], diagnostics: [], externalFiles: [], externalDiagnostics: [],
    packageEntries: ['alice', 'beatrice'].map(owner => ({ model, kind: 'motion', namespace: 'installed', sourceKey: `group/${owner}/mtn_smile02_R_school_winter_hs_1st`, key: `installed@group/${owner}:mtn_smile02_R_school_winter_hs_1st`, description: '微笑回应，右侧，冬季校服' })) };
}
function mount(snapshot = fixture()) {
  const onChange = vi.fn();
  const select = vi.fn<InspectorPerformanceCatalog['select']>(async (_kind, key) => ({ ok: true, kind: 'motion', value: { kind: 'resource', key }, entry: snapshot.packageEntries!.find(entry => entry.key === key)! }));
  render(<Live2DResourceSelect modelPath={model} kind="motion" value="" onChange={onChange} performanceCatalog={{ snapshot, loading: false, refresh: vi.fn(), select }} />);
  return { select, onChange };
}

describe('goal-directed performance navigation', () => {
  it('opens directly on the current role package motions and selects one without browsing model motions', async () => {
    const { select, onChange } = mount();
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: 'mtn_smile02_R_school_winter_hs_1st' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('installed@group/alice:mtn_smile02_R_school_winter_hs_1st'));
    expect(select).toHaveBeenCalledExactlyOnceWith('motion', 'installed@group/alice:mtn_smile02_R_school_winter_hs_1st');
  });
  it('finds a specified other character, intent and outfit in five clicks without search', async () => {
    const { onChange } = mount();
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: /^group\/beatrice / }));
    fireEvent.click(screen.getByRole('button', { name: /^微笑 02/ }));
    fireEvent.click(screen.getByRole('button', { name: 'mtn_smile02_R_school_winter_hs_1st' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('installed@group/beatrice:mtn_smile02_R_school_winter_hs_1st'));
  });
  it('uses whole path segments and unique owner names, with no character-specific prefix', () => {
    expect(matchPerformanceOwner('/lib/soyo/casual-2023/model.json', ['anon', 'soyo'])).toBe('soyo');
    expect(matchPerformanceOwner('/lib/beatrice/casual/model.json', ['group/alice', 'group/beatrice'])).toBe('group/beatrice');
    expect(matchPerformanceOwner('/lib/notsoyo/model.json', ['anon', 'soyo'])).toBeUndefined();
    expect(matchPerformanceOwner('/lib/alice/model.json', ['one/alice', 'two/alice'])).toBeUndefined();
    expect(matchPerformanceOwner('/lib/casual-2023/model.json', ['anon', 'soyo'])).toBeUndefined();
    const snapshot = { ...fixture(), modelOwners: { [model]: 'group/beatrice' } };
    expect(performanceItems(snapshot, model).filter(item => item.group === '当前角色').every(item => item.key.includes('beatrice'))).toBe(true);
  });
  it('uses assigned package roles and unique display names before model bindings and path hints', () => {
    const snapshot: PerformanceCatalogSnapshot = { ...fixture(), packageEntries: [
      { model, kind: 'motion', namespace: 'installed', sourceKey: 'group/alice/wave', owner: '爱音', key: 'installed@爱音:wave' },
      { model, kind: 'motion', namespace: 'installed', sourceKey: 'group/alice/wave', owner: 'group/beatrice', key: 'installed@group/beatrice:wave' },
    ] };
    const items = performanceItems(snapshot, model, 'alice', false, 'beatrice');
    expect(items[0]).toMatchObject({ key: 'installed@group/beatrice:wave', group: '当前角色' });
    expect(items.find(item => item.key === 'installed@爱音:wave')?.group).toBe('爱音');
    const bound = performanceItems({ ...snapshot, modelOwners: { [model]: '爱音' } }, model, 'alice', false, 'beatrice');
    expect(bound[0]).toMatchObject({ key: 'installed@group/beatrice:wave', group: '当前角色' });
    expect(bound.filter(item => item.group === '当前角色').every(item => item.namespace === 'installed' && item.owner === 'group/beatrice')).toBe(true);
    const unmatched = performanceItems(snapshot, model, 'alice', false, 'not-a-package-role');
    expect(unmatched.some(item => item.group === '当前角色' && !item.namespace)).toBe(true);
    expect(matchPerformanceOwner('', ['one/alice', 'two/alice'], undefined, 'alice')).toBeUndefined();
    expect(matchPerformanceOwner('', ['one/alice', 'two/alice'], undefined, 'two/alice')).toBe('two/alice');
    expect(matchPerformanceOwner('', ['alice'], undefined, 'alic')).toBeUndefined();
  });
  it('keeps independent files previewable without writing a scene value', () => {
    const snapshot: PerformanceCatalogSnapshot = { ...fixture(), externalFiles: [{ identity: { source: 'externalFile', kind: 'motion', reference: 'motions/wave.motion3.json' }, name: 'wave', status: 'discovered', applicationStatus: 'unsupported', declarations: [] }] };
    const { select, onChange } = mount(snapshot);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: /^独立文件 / }));
    expect(screen.getByText('仅浏览、不可应用')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'wave' }));
    expect(select).not.toHaveBeenCalled(); expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '预览 wave' })).toBeTruthy();
  });
});

for (const [family, file, owner] of [
  ['Cubism 3+', process.env.AEON_CUBISM_TEST_MODEL, 'mygo/anon'],
  ['Cubism 2', join(homedir(), 'c2eg/casual-2023/model.json'), 'anon'],
] as const) {
  const available = file && await access(file).then(() => true, () => false);
  it.skipIf(!available)(`${family} real example: every owned motion has a goal category and a bounded variant list`, async () => {
    const context = new PerformanceSceneContext({ schemaVersion: 5, sceneId: 'fixture', meta: { title: 'Fixture', characters: [{ id: 'character', name: 'Character', model: file! }] }, statements: [] });
    const snapshot = await new Live2DPerformanceCatalog({ readFile: async path => ({ path, data: await readFile(path, 'utf8') }) }, async path => resolve(path)).query({ context,
      locator: { kind: 'insert-statement', statementIndex: 0, time: 0, target: 'character' } });
    const items = performanceItems({ ...snapshot, modelOwners: { [file!]: owner } }, file!).filter(item => item.kind === 'motion' && item.group === '当前角色');
    const sections = performanceSections(items);
    expect(items.length).toBeGreaterThan(40);
    expect(sections.length).toBeLessThanOrEqual(24);
    expect(sections.every(section => section.items.length <= 18)).toBe(true);
    expect(sections.some(section => section.label.startsWith('微笑'))).toBe(true);
    expect(items.every(item => item.key.startsWith(`${owner}/`))).toBe(true);
    process.stdout.write(`${family}: ${snapshot.entries.filter(entry => entry.identity.kind === 'motion').length} motions; ${items.length} owned, ${sections.length} intent categories, max ${Math.max(...sections.map(section => section.items.length))} variants\n`);
  });
}
