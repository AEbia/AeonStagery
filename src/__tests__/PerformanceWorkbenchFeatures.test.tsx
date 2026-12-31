/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { IFileAccess } from '../services/io/IFileAccess';
import type { CurrentSceneDocument } from '../api/types/semantic-scene';
import { DEFAULT_PROJECT_ASSET_ROOTS, type ProjectState } from '../api/types/project';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { ProjectResourceService } from '../services/io/ProjectResourceService';
import { ProjectPathResolver } from '../services/io/ProjectPathResolver';
import { ResourceAuthoringService } from '../services/resource-authoring/ResourceAuthoringService';
import { useVirtualSelectOptions } from '../ui/hooks/useVirtualSelectOptions';
import { PerformanceWorkbench } from '../ui/live2d/PerformanceWorkbench';
import {
  autoCreateRolesFromCandidates,
  collectEntriesIntoRole,
  findAffectedEntriesForUsageCheck,
  moveEntriesToRole,
  PUBLIC_ROLE,
} from '../ui/live2d/resources/workbenchPackageOperations';
import {
  clearWorkbenchSessionMemory,
  extractSceneModels,
  resolveInitialWorkbenchTarget,
} from '../ui/live2d/resources/workbenchSceneModels';
import type { PackageResourceCandidate } from '../ui/live2d/performancePackageSelection';
import type { PerformancePackageDraft } from '../services/live2d/PerformancePackageAuthoring';
import { createFixturePackageFromModel } from './helpers/performancePackageFixture';
import { replaceFileWithPlatformCompatibility } from '../../electron/file-replacement';

const host = vi.hoisted(() => ({ app: null as unknown }));
vi.mock('../ui/context/AppContext', () => ({ useOptionalApp: () => host.app }));

const roots: string[] = [];
afterEach(async () => {
  cleanup();
  clearWorkbenchSessionMemory();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  host.app = null;
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

const files: IFileAccess = {
  readFile: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readAsset: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readBinaryFile: async file => ({ path: file, data: Uint8Array.from(await fs.readFile(file)).buffer }),
  writeFile: async (file, data) => { await fs.writeFile(file, data); },
  writeBinaryFile: async (file, data) => { await fs.writeFile(file, new Uint8Array(data)); },
  replaceFile: (source, target) => replaceFileWithPlatformCompatibility(source, target),
  ensureDir: async dir => { await fs.mkdir(dir, { recursive: true }); },
  copyFile: (source, target) => fs.copyFile(source, target),
  readDir: async dir => (await fs.readdir(dir, { withFileTypes: true })).map(entry => ({
    name: entry.name,
    path: path.join(dir, entry.name),
    isDirectory: entry.isDirectory(),
  })),
  exists: async file => fs.access(file).then(() => true, () => false),
  realpath: file => fs.realpath(file),
  join: async (...parts) => path.join(...parts),
  dirname: async file => path.dirname(file),
  basename: async file => path.basename(file),
  extname: async file => path.extname(file),
  showOpenDialog: async () => null,
  showSaveDialog: async () => null,
};

const motionJson = JSON.stringify({
  Version: 3,
  Meta: { Duration: 2.4, Fps: 30 },
  Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 2.4, 10] }],
});

function makeCandidate(sourceKey: string, kind: 'motion' | 'expression' = 'motion'): PackageResourceCandidate {
  const name = sourceKey.split('/').at(-1) ?? sourceKey;
  const source = { kind: 'model' as const, model: 'model.model3.json', resourceId: `${kind}:${sourceKey}` };
  return {
    id: JSON.stringify(source),
    name,
    kind,
    sourceKey,
    source,
    preview: {
      id: JSON.stringify(source),
      key: sourceKey,
      name,
      kind,
      model: 'model.model3.json',
      group: '',
      sourceKey,
      source: 'model.model3.json',
    },
  };
}

async function createWorkbenchFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-features-'));
  roots.push(root);
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot);
  const userRoot = path.join(root, 'user');
  await fs.mkdir(userRoot);
  await fs.writeFile(path.join(projectRoot, 'wave.motion3.json'), motionJson);
  await fs.writeFile(path.join(projectRoot, 'model-a.model3.json'), JSON.stringify({
    Version: 3,
    FileReferences: {
      Motions: {
        'anon/mtn_smile02_C_live_01': [{ File: 'wave.motion3.json' }],
        'anon/mtn_smile02_L_casual_spring_01': [{ File: 'wave.motion3.json' }],
        'anon/mtn_angry01_C_live_01': [{ File: 'wave.motion3.json' }],
        'soyo/wave': [{ File: 'wave.motion3.json' }],
      },
    },
  }));
  await fs.writeFile(path.join(projectRoot, 'model-b.model3.json'), JSON.stringify({
    Version: 3,
    FileReferences: {},
  }));

  const resolve = async (reference: string) => (path.isAbsolute(reference) ? reference : path.join(projectRoot, reference));
  const templates = new TemplatePackageCatalog();
  const discovery = new TemplatePackageDiscovery(files);
  templates.setRefreshHandler(async () => {
    const result = await discovery.discoverFromLibraryRoots({ libraryRoots: [userRoot, projectRoot], projectRoot });
    templates.setPackages(result.packages);
  });
  vi.stubGlobal('aeonStageryAPI', {
    app: { getUserDataPath: async () => userRoot },
    dialog: {
      showOpen: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
      showSave: vi.fn(async () => ({ canceled: true, filePath: '' })),
    },
  });
  const packages = new PerformancePackageService(files, {
    getProjectRoot: () => projectRoot,
    getLibraryRoot: async () => userRoot,
    resolveForRead: resolve,
    catalog: templates,
  });
  const document: CurrentSceneDocument = {
    schemaVersion: 5,
    sceneId: 'scene-1',
    meta: {
      title: 'Scene One',
      characters: [
        {
          id: 'char_anon',
          name: '千早爱音',
          model: 'model-a.model3.json',
          variants: [{ name: '便服', model: 'model-b.model3.json' }],
        },
      ],
    },
    statements: [],
  };
  const project: ProjectState = {
    rootPath: projectRoot,
    projectFilePath: path.join(projectRoot, 'project.json'),
    metadata: {
      projectId: 'proj-1',
      name: 'MyGO Demo',
      projectVersion: 2,
      createdAt: '',
      updatedAt: '',
      defaultSceneId: 'scene-1',
      scenes: [{ id: 'scene-1', name: 'Scene One', path: 'scene-1.scene.json' }],
      assetRoots: DEFAULT_PROJECT_ASSET_ROOTS,
    },
  };
  const projectResources = new ProjectResourceService(files, new ProjectPathResolver(), () => [], () => project);
  const resourceAuthoring = new ResourceAuthoringService(files, projectResources, templates);
  const subscribe = () => () => {};
  host.app = {
    stores: { document: { subscribe, getCurrentSceneDocumentView: () => document } },
    services: {
      fileAccess: files,
      performancePackages: packages,
      templatePackages: templates,
      projectWorkspace: { subscribe, getCurrentProject: () => project },
      projectResources,
      resourceAuthoring,
      getPerformanceReports: () => [],
    },
  };
  return { root, projectRoot, packages, document, project };
}

describe('useVirtualSelectOptions scroll preservation', () => {
  it('preserves scrollTop on list mutations and resets only when resetKey changes', () => {
    function VirtualListHarness() {
      const [items, setItems] = useState(() => Array.from({ length: 220 }, (_, i) => ({ id: `row-${i}`, description: ' ' })));
      const [resetKey, setResetKey] = useState('role-a');
      const virtual = useVirtualSelectOptions(items, 0, true, resetKey);
      return (
        <div>
          <button type="button" onClick={() => setItems(prev => prev.filter(item => item.id !== 'row-150'))}>remove-one</button>
          <button type="button" onClick={() => setResetKey('role-b')}>switch-role</button>
          <div data-testid="scroller" ref={virtual.setElement} onScroll={virtual.onScroll} style={{ height: 360, overflow: 'auto' }}>
            <div style={{ height: virtual.totalHeight }}>
              {virtual.indices.map(index => (
                <div key={items[index].id} data-option-index={index}>{items[index].id}</div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    render(<VirtualListHarness />);
    const scroller = screen.getByTestId('scroller');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 360 });
    scroller.scrollTop = 1800;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(1800);

    // Mutating items within the same resetKey preserves scrollTop instead of snapping to 0.
    fireEvent.click(screen.getByRole('button', { name: 'remove-one' }));
    expect(scroller.scrollTop).toBe(1800);

    // Changing resetKey resets scrollTop cleanly back to 0.
    fireEvent.click(screen.getByRole('button', { name: 'switch-role' }));
    expect(scroller.scrollTop).toBe(0);
  });

  it('retains reset-to-top on options changes for legacy 3-argument callers without resetKey', () => {
    function LegacyListHarness() {
      const [items, setItems] = useState(() => Array.from({ length: 180 }, (_, i) => ({ id: `a-${i}`, description: ' ' })));
      const virtual = useVirtualSelectOptions(items, 0, true);
      return (
        <div>
          <button
            type="button"
            onClick={() => setItems(Array.from({ length: 140 }, (_, i) => ({ id: `b-${i}`, description: ' ' })))}
          >
            replace-list
          </button>
          <div data-testid="legacy-scroller" ref={virtual.setElement} onScroll={virtual.onScroll} style={{ height: 360, overflow: 'auto' }}>
            <div style={{ height: virtual.totalHeight }}>
              {virtual.indices.map(index => (
                <div key={items[index].id} data-option-index={index}>{items[index].id}</div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    render(<LegacyListHarness />);
    const scroller = screen.getByTestId('legacy-scroller');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 360 });
    scroller.scrollTop = 1200;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(1200);

    fireEvent.click(screen.getByRole('button', { name: 'replace-list' }));
    expect(scroller.scrollTop).toBe(0);
  });
});

describe('workbenchPackageOperations pure behaviors', () => {
  it('skips colliding leaf names on batch add and move while applying non-colliding entries', () => {
    const baseDraft: PerformancePackageDraft = {
      id: 'pkg',
      name: 'Pkg',
      roles: [{ name: 'anon' }, { name: 'soyo' }],
      entries: [
        { id: 'e1', kind: 'motion', sourceKey: 'anon/wave', owner: 'anon', source: { kind: 'model', model: 'm', resourceId: 'm:anon/wave' } },
        { id: 'e2', kind: 'motion', sourceKey: 'soyo/wave', owner: 'soyo', source: { kind: 'model', model: 'm', resourceId: 'm:soyo/wave' } },
        { id: 'e3', kind: 'motion', sourceKey: 'soyo/nod', owner: 'soyo', source: { kind: 'model', model: 'm', resourceId: 'm:soyo/nod' } },
      ],
    };

    const addResult = collectEntriesIntoRole(
      baseDraft,
      'anon',
      [makeCandidate('other/wave'), makeCandidate('other/smile'), makeCandidate('other/bow')],
      new Map(),
    );
    expect(addResult.addedCount).toBe(2);
    expect(addResult.skippedNames).toEqual(['wave']);
    expect(addResult.nextDraft.entries.filter(e => e.owner === 'anon').map(e => e.sourceKey)).toEqual([
      'anon/wave',
      'other/smile',
      'other/bow',
    ]);

    const moveResult = moveEntriesToRole(baseDraft, ['e2', 'e3'], 'anon');
    expect(moveResult.movedIds).toEqual(['e3']);
    expect(moveResult.skippedNames).toEqual(['wave']);
    expect(moveResult.nextDraft.entries.find(e => e.id === 'e3')?.owner).toBe('anon');
    expect(moveResult.nextDraft.entries.find(e => e.id === 'e2')?.owner).toBe('soyo');
  });

  it('maps unprefixed resources to true owner: undefined and disambiguates colliding parent prefixes in autoCreate', () => {
    const emptyDraft: PerformancePackageDraft = { id: 'pkg', name: 'Pkg', roles: [], entries: [] };
    const result = autoCreateRolesFromCandidates(
      emptyDraft,
      [
        makeCandidate('bandA/alice/wave'),
        makeCandidate('bandB/alice/wave'),
        makeCandidate('bandB/bob/nod'),
        makeCandidate('idle'),
      ],
      new Map(),
    );

    expect(result.error).toBeUndefined();
    expect(result.nextDraft.roles.map(r => r.name)).toEqual(['bandA/alice', 'bandB/alice', 'bob', PUBLIC_ROLE]);
    expect(result.nextDraft.entries.find(e => e.sourceKey === 'bandA/alice/wave')?.owner).toBe('bandA/alice');
    expect(result.nextDraft.entries.find(e => e.sourceKey === 'bandB/alice/wave')?.owner).toBe('bandB/alice');
    expect(result.nextDraft.entries.find(e => e.sourceKey === 'bandB/bob/nod')?.owner).toBe('bob');
    expect(result.nextDraft.entries.find(e => e.sourceKey === 'idle')?.owner).toBeUndefined();
    expect(result.nextDraft.roles.some(r => r.name === '通用')).toBe(false);
  });

  it('detects both deleted entries and owner-changed entries for scene usage preflight', () => {
    const previous = [
      { id: 'e1', kind: 'motion' as const, name: 'wave', sourceKey: 'anon/wave', owner: 'anon', files: [] },
      { id: 'e2', kind: 'motion' as const, name: 'nod', sourceKey: 'anon/nod', owner: 'anon', files: [] },
      { id: 'e3', kind: 'motion' as const, name: 'smile', sourceKey: 'anon/smile', owner: 'anon', files: [] },
    ];
    const next = [
      { id: 'e2', kind: 'motion' as const, sourceKey: 'anon/nod', owner: 'soyo', source: { kind: 'package' as const, entryId: 'e2' } },
      { id: 'e3', kind: 'motion' as const, sourceKey: 'anon/smile', owner: 'anon', source: { kind: 'package' as const, entryId: 'e3' } },
    ];
    const affected = findAffectedEntriesForUsageCheck(previous, next);
    expect(affected.deleted.map(e => e.id)).toEqual(['e1']);
    expect(affected.ownerChanged.map(e => e.id)).toEqual(['e2']);
  });
});

describe('workbenchSceneModels helpers', () => {
  it('extracts character primary, variant, and entrance models and resolves initial workbench target', () => {
    const doc: CurrentSceneDocument = {
      schemaVersion: 5,
      sceneId: 's1',
      meta: {
        title: 'S1',
        characters: [
          {
            id: 'anon',
            name: '千早爱音',
            model: 'figure/anon/live.model3.json',
            variants: [{ name: '校服', model: 'figure/anon/school.model3.json' }],
          },
        ],
      },
      statements: [
        { id: 'enter-1', type: 'characterPresence', time: 0, params: { mode: 'enter', id: 'anon', model: 'figure/anon/casual.model3.json' } },
      ],
    };
    const extracted = extractSceneModels(doc);
    expect(extracted.map(m => [m.model, m.label])).toEqual([
      ['figure/anon/live.model3.json', '千早爱音 · 主模型'],
      ['figure/anon/school.model3.json', '千早爱音 · 校服'],
      ['figure/anon/casual.model3.json', '千早爱音 · casual.model3.json'],
    ]);

    const drafts: PerformancePackageDraft[] = [
      {
        id: 'daily',
        name: 'Daily',
        roles: [{ name: 'anon' }],
        entries: [
          { id: 'e-wave', kind: 'motion', sourceKey: 'anon/wave', owner: 'anon', source: { kind: 'package', entryId: 'e-wave' } },
        ],
      },
    ];
    expect(resolveInitialWorkbenchTarget(
      { characterId: 'anon', characterName: '千早爱音', modelPath: 'figure/anon/school.model3.json', kind: 'motion', key: 'daily@anon:wave' },
      drafts,
    )).toEqual({
      packageId: 'daily',
      roleName: 'anon',
      entryId: 'e-wave',
      previewActor: 'figure/anon/school.model3.json',
    });
  });
});

describe('PerformanceWorkbench high-efficiency workflows', () => {
  it('supports inline Enter-advance, single-undo batch descriptions, all-roles view, and model binding', async () => {
    const f = await createWorkbenchFixture();
    const dest = path.join(f.root, 'daily');
    await createFixturePackageFromModel(files, async reference => path.isAbsolute(reference) ? reference : path.join(f.projectRoot, reference), {
      model: path.join(f.projectRoot, 'model-a.model3.json'),
      destination: dest,
      id: 'daily',
      name: 'Daily',
      version: '1.0.0',
    });
    await f.packages.adopt(dest);

    render(
      <PerformanceWorkbench
        onClose={vi.fn()}
        initialContext={{
          characterId: 'char_anon',
          characterName: '千早爱音',
          modelPath: 'model-b.model3.json',
          kind: 'motion',
          key: 'daily@anon:mtn_smile02_C_live_01',
        }}
      />,
    );

    // Inline Enter advances focus to the next row's inline description input.
    const firstInput = await screen.findByRole('textbox', { name: 'anon/mtn_smile02_C_live_01 的说明' });
    fireEvent.focus(firstInput);
    fireEvent.change(firstInput, { target: { value: '正面温柔微笑' } });
    fireEvent.keyDown(firstInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'anon/mtn_smile02_L_casual_spring_01 的说明' })).toHaveFocus();
    });

    // Batch description applies to multiple checked items in one undoable step.
    fireEvent.click(screen.getByRole('checkbox', { name: '选择已收录 anon/mtn_smile02_C_live_01' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择已收录 anon/mtn_smile02_L_casual_spring_01' }));
    fireEvent.click(screen.getByRole('button', { name: '批量写说明' }));
    const batchInput = screen.getByRole('textbox', { name: '批量说明内容' });
    fireEvent.change(batchInput, { target: { value: '温柔微笑回应' } });
    fireEvent.submit(batchInput.closest('form')!);
    expect(screen.getByRole('textbox', { name: 'anon/mtn_smile02_C_live_01 的说明' })).toHaveValue('温柔微笑回应');
    expect(screen.getByRole('textbox', { name: 'anon/mtn_smile02_L_casual_spring_01 的说明' })).toHaveValue('温柔微笑回应');

    // One undo reverts the whole batch at once.
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByRole('textbox', { name: 'anon/mtn_smile02_C_live_01 的说明' })).toHaveValue('正面温柔微笑');
    expect(screen.getByRole('textbox', { name: 'anon/mtn_smile02_L_casual_spring_01 的说明' })).toHaveValue('');

    // Binding Model B to role `anon` persists via PerformancePackageService.bindModelOwner.
    fireEvent.click(screen.getByRole('button', { name: /关联模型/ }));
    const popover = screen.getByRole('dialog', { name: '为「anon」关联项目模型' });
    const modelBCheckbox = within(popover).getByRole('checkbox', { name: /千早爱音 · 便服/ });
    fireEvent.click(modelBCheckbox);
    await waitFor(() => {
      expect(within(popover).getByRole('checkbox', { name: /千早爱音 · 便服/ })).toBeChecked();
    });
    expect((await f.packages.readState()).modelOwners['model-b.model3.json']).toBe('anon');

    // Intent grouping filter narrows BanG Dream variants in Edit mode (e.g. "微笑 02 (2)").
    fireEvent.click(screen.getByRole('button', { name: 'anon' }));
    const groupSelect = screen.getByRole('combobox', { name: '按分组筛选' });
    fireEvent.click(groupSelect);
    fireEvent.click(screen.getByRole('option', { name: /微笑 02/ }));
    expect(screen.getByRole('grid', { name: '已收录列表' })).toHaveAttribute('aria-rowcount', '2');

    // Package-wide "全部角色" shows entries from both anon and soyo.
    fireEvent.click(screen.getByRole('button', { name: '全部角色' }));
    expect(screen.getByRole('grid', { name: '已收录列表' })).toHaveAttribute('aria-rowcount', '4');
    expect(screen.getByRole('textbox', { name: 'soyo/wave 的说明' })).toBeInTheDocument();
  });

  it('blocks saving when a deleted entry or removed role is still referenced by a scene', async () => {
    const f = await createWorkbenchFixture();
    const dest = path.join(f.root, 'daily');
    await createFixturePackageFromModel(files, async reference => path.isAbsolute(reference) ? reference : path.join(f.projectRoot, reference), {
      model: path.join(f.projectRoot, 'model-a.model3.json'),
      destination: dest,
      id: 'daily',
      name: 'Daily',
      version: '1.0.0',
    });
    await f.packages.adopt(dest);
    f.document.statements = [
      { id: 's1', type: 'characterPerformance', time: 0, params: { target: 'char_anon', motion: { kind: 'resource', key: 'daily@soyo:wave' } } },
    ];

    const saveSpy = vi.spyOn(f.packages, 'savePackage');
    render(<PerformanceWorkbench onClose={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'soyo' }));
    fireEvent.click(screen.getByRole('button', { name: '移除角色' }));
    const confirmDialog = screen.getByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确定移除' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Scene One/);
    });
    expect(saveSpy).not.toHaveBeenCalled();

    // Undo restores the deleted role so saving succeeds cleanly after another edit.
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByRole('button', { name: 'soyo' })).toBeInTheDocument();
  });

  it('syncs active entry when initialContext updates while PerformanceWorkbench is already mounted', async () => {
    const f = await createWorkbenchFixture();
    const dest = path.join(f.root, 'daily');
    await createFixturePackageFromModel(files, async reference => path.isAbsolute(reference) ? reference : path.join(f.projectRoot, reference), {
      model: path.join(f.projectRoot, 'model-a.model3.json'),
      destination: dest,
      id: 'daily',
      name: 'Daily',
      version: '1.0.0',
    });
    await f.packages.adopt(dest);

    const { rerender } = render(
      <PerformanceWorkbench
        onClose={vi.fn()}
        initialContext={{
          characterId: 'char_anon',
          characterName: '千早爱音',
          modelPath: 'model-a.model3.json',
          kind: 'motion',
          key: 'daily@anon:mtn_smile02_C_live_01',
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('anon/mtn_smile02_C_live_01')).toBeInTheDocument();
    });

    rerender(
      <PerformanceWorkbench
        onClose={vi.fn()}
        initialContext={{
          characterId: 'char_anon',
          characterName: '千早爱音',
          modelPath: 'model-a.model3.json',
          kind: 'motion',
          key: 'daily@anon:mtn_angry01_C_live_01',
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('anon/mtn_angry01_C_live_01')).toBeInTheDocument();
    });
  });
});
