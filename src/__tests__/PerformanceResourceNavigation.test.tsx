/** @vitest-environment jsdom */
import { readFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PerformanceCatalogSnapshot } from '../services/live2d/Live2DPerformanceCatalog';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { eventBus } from '../api/events';
import { Live2DResourceSelect } from '../ui/timeline/inspector/Live2DResourceSelect';
import {
  formatPerformanceTriggerLabel,
  itemOriginOf,
  matchPerformanceOwner,
  performanceItems,
  searchPerformanceItems,
} from '../ui/live2d/performanceBrowserModel';
import {
  compactPerformanceSections,
  performanceSections,
  sharedSectionDescription,
  shouldUsePerformanceSections,
} from '../ui/live2d/performanceNavigation';
import { resetPerformancePickerPreferences } from '../ui/live2d/PerformanceBrowser';
import type { InspectorPerformanceCatalog } from '../ui/timeline/inspector/useModelData';

const host = vi.hoisted(() => ({
  bindModelOwner: vi.fn(async (_model: string, _owner: string) => ({ schemaVersion: 1 as const, packages: [], modelOwners: {} })),
}));
vi.mock('../ui/context/AppContext', () => ({
  useOptionalApp: () => ({
    services: {
      performancePackages: { bindModelOwner: host.bindModelOwner },
    },
  }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetPerformancePickerPreferences();
});

const model = '/library/group/alice/live_01/model.model3.json';
const packageNames = new Map<string, string>([['installed', '日常表演包']]);

function fixture(): PerformanceCatalogSnapshot {
  const keys = ['alice', 'beatrice'].flatMap(owner => ['angry01', 'smile02'].flatMap(intent => ['C', 'L', 'R'].flatMap(direction =>
    ['casual_spring_01', 'casual_spring_01_glasses', 'live_01', 'roomwear_01', 'school_summer_hs_1st', 'school_winter_hs_1st'].map(outfit => `group/${owner}/mtn_${intent}_${direction}_${outfit}`))));
  const entries = keys.map(key => ({
    identity: { model, kind: 'motion' as const, key },
    modelSource: { model, resolvedPath: model, runtimeFamily: 'cubism3-plus' as const, declaration: {}, composition: [] },
    declarations: [],
    annotations: [],
    status: 'selectable' as const,
  }));
  return {
    revision: 'test',
    status: 'ready',
    position: { ok: true, value: { characterId: 'alice', model, time: 0, statementOrder: 0, companionOrder: 0 } },
    entries,
    reads: [],
    diagnostics: [],
    externalFiles: [],
    externalDiagnostics: [],
    packageEntries: ['alice', 'beatrice'].map(owner => ({
      model,
      kind: 'motion',
      namespace: 'installed',
      sourceKey: `group/${owner}/mtn_smile02_R_school_winter_hs_1st`,
      key: `installed@group/${owner}:mtn_smile02_R_school_winter_hs_1st`,
      description: owner === 'alice' ? '微笑回应，右侧，冬季校服' : '温柔点头致意',
    })),
  };
}

function mount(
  snapshot = fixture(),
  options: { value?: string; kind?: 'motion' | 'expression'; charId?: string; character?: { id?: string; name?: string; model?: string } } = {},
) {
  const onChange = vi.fn();
  const refresh = vi.fn();
  const select = vi.fn<InspectorPerformanceCatalog['select']>(async (kind, key) => {
    const pkgEntry = snapshot.packageEntries?.find(entry => entry.kind === kind && entry.key === key);
    const nativeEntry = snapshot.entries.find(entry => entry.identity.kind === kind && entry.identity.key === key);
    const entry = pkgEntry ?? nativeEntry!;
    return kind === 'motion'
      ? { ok: true, kind, value: { kind: 'resource', key }, entry }
      : { ok: true, kind, value: key, entry };
  });
  render(
    <Live2DResourceSelect
      modelPath={model}
      kind={options.kind ?? 'motion'}
      value={options.value ?? ''}
      charId={options.charId}
      character={options.character}
      onChange={onChange}
      performanceCatalog={{ snapshot, loading: false, refresh, select, packageNames }}
    />,
  );
  return { select, onChange, refresh };
}

describe('goal-directed performance navigation', () => {
  it('opens directly on current role package motions with description front-and-center', async () => {
    const { select, onChange } = mount();
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByTitle('installed@group/alice:mtn_smile02_R_school_winter_hs_1st'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('installed@group/alice:mtn_smile02_R_school_winter_hs_1st'));
    expect(select).toHaveBeenCalledExactlyOnceWith('motion', 'installed@group/alice:mtn_smile02_R_school_winter_hs_1st');
  });

  it('borrows another character package motion without browsing model-native entries', async () => {
    const { onChange } = mount();
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: /^group\/beatrice / }));
    fireEvent.click(screen.getByTitle('installed@group/beatrice:mtn_smile02_R_school_winter_hs_1st'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('installed@group/beatrice:mtn_smile02_R_school_winter_hs_1st'));
  });

  it('preserves per-character model-native groups and BanG Dream intent tiles even when a package matches', async () => {
    const snapshot = fixture();
    const items = performanceItems(snapshot, model, undefined, false, undefined, packageNames);
    const nativeItems = items.filter(item => itemOriginOf(item) === 'native');
    // Model-native motions are NOT collapsed into a single '模型自带' bucket.
    expect(nativeItems.some(item => item.group === '当前角色' && item.owner === 'group/alice')).toBe(true);
    expect(nativeItems.some(item => item.group === 'group/beatrice' && item.owner === 'group/beatrice')).toBe(true);
    expect(nativeItems.some(item => item.group === '模型自带')).toBe(false);

    // User switches to 模型自带 -> group/beatrice -> BanG Dream 微笑 02 tile -> selects beatrice's native motion.
    const { onChange } = mount(snapshot);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /模型自带/ }));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: /^group\/beatrice / }));
    fireEvent.click(screen.getByRole('button', { name: /微笑 02/ }));
    fireEvent.click(screen.getByTitle('group/beatrice/mtn_smile02_R_school_winter_hs_1st'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('group/beatrice/mtn_smile02_R_school_winter_hs_1st'));
  });

  it('binds a model owner in 1 click from role tiles and emits workbench launch context', async () => {
    const emitSpy = vi.spyOn(eventBus, 'emit');
    const { refresh } = mount(fixture(), {
      charId: 'alice',
      character: { id: 'alice', name: '爱丽丝', model },
      value: 'installed@group/alice:mtn_smile02_R_school_winter_hs_1st',
    });
    // Trigger shows concise description rather than raw pkg@owner:name key.
    expect(screen.getByRole('combobox').textContent).toBe('微笑回应，右侧，冬季校服');

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: '将 group/beatrice 设为当前模型默认角色' }));
    await waitFor(() => expect(host.bindModelOwner).toHaveBeenCalledWith(model, 'group/beatrice'));
    expect(refresh).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '编辑动作包' }));
    expect(emitSpy).toHaveBeenCalledWith('ui:openPerformanceWorkbench', {
      characterId: 'alice',
      characterName: '爱丽丝',
      modelPath: model,
      kind: 'motion',
      key: 'installed@group/alice:mtn_smile02_R_school_winter_hs_1st',
    });
  });

  it('uses whole path segments, explicit modelOwners bindings, and independent package/native matching', () => {
    expect(matchPerformanceOwner('/lib/soyo/casual-2023/model.json', ['anon', 'soyo'])).toBe('soyo');
    expect(matchPerformanceOwner('/lib/beatrice/casual/model.json', ['group/alice', 'group/beatrice'])).toBe('group/beatrice');
    expect(matchPerformanceOwner('/lib/notsoyo/model.json', ['anon', 'soyo'])).toBeUndefined();
    expect(matchPerformanceOwner('/lib/alice/model.json', ['one/alice', 'two/alice'])).toBeUndefined();
    expect(matchPerformanceOwner('/lib/casual-2023/model.json', ['anon', 'soyo'])).toBeUndefined();

    // Explicit modelOwners binding overrides path/display matching.
    const snapshot = { ...fixture(), modelOwners: { [model]: 'group/beatrice' } };
    expect(performanceItems(snapshot, model).filter(item => item.group === '当前角色').every(item => item.key.includes('beatrice'))).toBe(true);

    // Chinese displayName matching package role '爱音' still matches English native path 'group/alice' independently.
    const mixed: PerformanceCatalogSnapshot = {
      ...fixture(),
      packageEntries: [
        { model, kind: 'motion', namespace: 'installed', sourceKey: 'group/alice/wave', owner: '爱音', key: 'installed@爱音:wave' },
        { model, kind: 'motion', namespace: 'installed', sourceKey: 'group/beatrice/wave', owner: '素世', key: 'installed@素世:wave' },
      ],
    };
    const items = performanceItems(mixed, model, 'group/alice', false, '爱音', packageNames);
    const pkgCurrent = items.filter(item => itemOriginOf(item) === 'package' && item.group === '当前角色');
    const nativeCurrent = items.filter(item => itemOriginOf(item) === 'native' && item.group === '当前角色');
    expect(pkgCurrent.map(item => item.key)).toEqual(['installed@爱音:wave']);
    expect(nativeCurrent.length).toBeGreaterThan(0);
    expect(nativeCurrent.every(item => item.owner === 'group/alice')).toBe(true);
  });

  it('deduplicates identical package vs native keys in search and displays human package names', () => {
    const items = performanceItems(fixture(), model, undefined, false, undefined, packageNames);
    const groups = searchPerformanceItems(items, 'mtn_smile02_R_school_winter_hs_1st');
    expect(groups.map(group => group.id)).toEqual(['current-package', 'other-package']);
    expect(groups[0].items[0].packageName).toBe('日常表演包');
    // Native duplicates of the exact packaged sourceKey are omitted during general search.
    expect(groups.flatMap(group => group.items).some(item => itemOriginOf(item) === 'native')).toBe(false);

    // Cross-role bare sourceKey ('Idle' on Hero) must NOT hide Character B's own bare native 'Idle'.
    const bareItems = [
      { id: 'pkg:other', key: 'daily@Hero:Idle', name: 'Idle', kind: 'motion' as const, model, origin: 'package' as const, isCurrentCharacter: false, group: 'Hero', owner: 'Hero', namespace: 'daily', packageName: '日常包', sourceKey: 'Idle', description: '主角待机', source: '动作包 · 日常包' },
      { id: 'native:self', key: 'Idle', name: 'Idle', kind: 'motion' as const, model, origin: 'native' as const, isCurrentCharacter: true, group: '当前角色', sourceKey: 'Idle', source: '模型自带' },
    ];
    const bareGroups = searchPerformanceItems(bareItems, 'Idle');
    expect(bareGroups.map(group => group.id)).toEqual(['other-package', 'native']);
    expect(bareGroups.find(group => group.id === 'native')?.items.map(item => item.key)).toEqual(['Idle']);

    // Current character's own bare package entry DOES deduplicate its own bare native entry.
    const ownBareItems = [
      { ...bareItems[0], isCurrentCharacter: true, group: '当前角色' },
      bareItems[1],
    ];
    const ownBareGroups = searchPerformanceItems(ownBareItems, 'Idle');
    expect(ownBareGroups.map(group => group.id)).toEqual(['current-package']);
  });

  it('matches flat package roles when modelOwners is hierarchical without breaking cross-band isolation', () => {
    const hierarchicalModel = '/library/custom/outfit/model.model3.json';
    const snapshot: PerformanceCatalogSnapshot = {
      ...fixture(),
      entries: [],
      modelOwners: { [hierarchicalModel]: 'mygo/anon' },
      packageEntries: [
        { model: hierarchicalModel, kind: 'motion', namespace: 'installed', sourceKey: 'anon/wave', owner: 'anon', key: 'installed@anon:wave' },
        { model: hierarchicalModel, kind: 'motion', namespace: 'installed', sourceKey: 'otherband/anon/wave', owner: 'otherband/anon', key: 'installed@otherband/anon:wave' },
      ],
    };
    const items = performanceItems(snapshot, hierarchicalModel, undefined, false, undefined, packageNames);
    expect(items.find(item => item.key === 'installed@anon:wave')?.group).toBe('当前角色');
    expect(items.find(item => item.key === 'installed@otherband/anon:wave')?.group).toBe('otherband/anon');
  });

  it('stays on 模型自带 after pinning a native character role', async () => {
    mount(fixture(), { value: '' });
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /模型自带/ }));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: '将 group/beatrice 设为当前模型默认角色' }));
    await waitFor(() => expect(host.bindModelOwner).toHaveBeenCalledWith(model, 'group/beatrice'));
    expect(screen.getByRole('button', { name: /模型自带/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('activates BanG Dream tiles only when grouping compresses variants and avoids 1-item folder traps', () => {
    const bangItems = performanceItems(fixture(), model).filter(item => itemOriginOf(item) === 'native' && item.owner === 'group/alice');
    const bangSections = performanceSections(bangItems);
    expect(shouldUsePerformanceSections(bangItems, bangSections)).toBe(true);

    // Distinct ordinary motion names (25 unique stems) must NOT trigger 1-item tile folders.
    const ordinaryNames = [
      'alpha', 'bow', 'clap', 'dance', 'echo', 'frown', 'greet', 'hop', 'idle', 'jump',
      'kneel', 'laugh', 'march', 'nod', 'open', 'point', 'quiet', 'run', 'salute', 'turn',
      'up', 'victory', 'wave', 'yawn', 'zoom',
    ];
    const ordinaryItems = ordinaryNames.map(name => ({
      id: `model:motion:${name}`, key: name, name, kind: 'motion' as const, model,
      origin: 'native' as const, group: '当前角色', source: '模型自带',
    }));
    const ordinarySections = performanceSections(ordinaryItems);
    expect(shouldUsePerformanceSections(ordinaryItems, ordinarySections)).toBe(false);

    // Mixed BanG Dream + stray singletons fold singletons into one '其他' section.
    const compacted = compactPerformanceSections([
      ...bangSections,
      { id: 'special', label: 'special', items: [ordinaryItems[0]] },
      { id: 'bonus', label: 'bonus', items: [ordinaryItems[1]] },
    ]);
    expect(compacted.at(-1)).toMatchObject({ id: '__other__', label: '其他' });
    expect(compacted.at(-1)?.items).toHaveLength(2);

    // Section tile subtitle only appears when every item shares the same description.
    const varied = {
      id: 'smile02',
      label: '微笑 02',
      items: [
        { ...ordinaryItems[0], description: '右侧校服' },
        { ...ordinaryItems[1], description: '正面演出服' },
      ],
    };
    const uniform = {
      id: 'smile01',
      label: '微笑 01',
      items: [
        { ...ordinaryItems[0], description: '温柔微笑' },
        { ...ordinaryItems[1], description: '温柔微笑' },
      ],
    };
    expect(sharedSectionDescription(varied)).toBeUndefined();
    expect(sharedSectionDescription(uniform)).toBe('温柔微笑');
  });

  it('formats trigger labels cleanly without raw package prefixes', () => {
    const items = performanceItems(fixture(), model, undefined, false, undefined, packageNames);
    expect(formatPerformanceTriggerLabel('installed@group/alice:mtn_smile02_R_school_winter_hs_1st', items)).toBe('微笑回应，右侧，冬季校服');
    expect(formatPerformanceTriggerLabel('daily@alice:wave')).toBe('wave');
    expect(formatPerformanceTriggerLabel('installed@group/alice:mtn_smile02')).toBe('mtn_smile02');
    expect(formatPerformanceTriggerLabel('mygo/alice/mtn_smile02')).toBe('mtn_smile02');
    expect(formatPerformanceTriggerLabel('')).toBe('');
  });

  it('persists autoPreview toggle across close/reopen and omits independent files', () => {
    const snapshot: PerformanceCatalogSnapshot = {
      ...fixture(),
      externalFiles: [{ identity: { source: 'externalFile', kind: 'motion', reference: 'motions/wave.motion3.json' }, name: 'wave', status: 'discovered', applicationStatus: 'unsupported', declarations: [] }],
    };
    mount(snapshot);
    fireEvent.click(screen.getByRole('combobox'));
    const checkbox = screen.getByRole('checkbox', { name: '自动预览' }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('combobox'));
    expect((screen.getByRole('checkbox', { name: '自动预览' }) as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    expect(screen.queryByRole('button', { name: /^独立文件 / })).toBeNull();
  });

  it('restores selected item source, character role, and intent section on reopen', () => {
    const snapshot = fixture();
    mount(snapshot, { value: 'group/beatrice/mtn_smile02_R_school_winter_hs_1st' });
    fireEvent.click(screen.getByRole('combobox'));
    // Reopening jumps directly into 模型自带 -> group/beatrice -> 微笑 02 with the selected row visible.
    const selectedRows = screen.getAllByTitle('group/beatrice/mtn_smile02_R_school_winter_hs_1st');
    const selectedBtn = selectedRows.find(element => element.hasAttribute('data-resource-row'));
    expect(selectedBtn).toBeTruthy();
    expect(selectedBtn?.closest('[data-selected="true"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: /返回动作分类/ })).toBeTruthy();
  });

  it('uses expression-specific labels and does not trap ordinary expressions in 1-item tiles', () => {
    const expNames = Array.from({ length: 24 }, (_, idx) => `face${String.fromCharCode(97 + idx)}`);
    const snapshot: PerformanceCatalogSnapshot = {
      revision: 'exp-test',
      status: 'ready',
      position: { ok: true, value: { characterId: 'alice', model, time: 0, statementOrder: 0, companionOrder: 0 } },
      entries: expNames.map(key => ({
        identity: { model, kind: 'expression' as const, key },
        modelSource: { model, resolvedPath: model, runtimeFamily: 'cubism3-plus' as const, declaration: {}, composition: [] },
        declarations: [],
        annotations: [],
        status: 'selectable' as const,
      })),
      reads: [],
      diagnostics: [],
      externalFiles: [],
      externalDiagnostics: [],
    };
    mount(snapshot, { kind: 'expression' });
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getByPlaceholderText('搜索表情名称或说明…')).toBeTruthy();
    // Renders directly as a scrollable list (not 24 one-item tiles).
    expect(screen.getByRole('button', { name: 'facea' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'facex' })).toBeTruthy();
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
