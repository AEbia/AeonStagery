/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import type { IFileAccess } from '../services/io/IFileAccess';
import type { CurrentSceneDocument } from '../api/types/semantic-scene';
import { DEFAULT_PROJECT_ASSET_ROOTS, type ProjectState } from '../api/types/project';
import type { PreparedPerformance } from '../engine/runtime/Live2DRuntimeContracts';
import { PerformancePackageService } from '../services/live2d/PerformancePackageService';
import { TemplatePackageDiscovery } from '../services/template-package/TemplatePackageDiscovery';
import { TemplatePerformanceProfileAuthoringService } from '../services/template-package/TemplatePerformanceProfileAuthoring';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { createPerformanceProfileProviderFromTemplatePackages } from '../services/template-package/TemplatePerformanceProfileProvider';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { discoverExternalPerformanceFiles } from '../services/live2d/ExternalPerformanceFiles';
import { PerformanceWorkbench } from '../ui/live2d/PerformanceWorkbench';
import { useCharacterModelData } from '../ui/timeline/inspector/useModelData';
import { Live2DResourceSelect } from '../ui/timeline/inspector/Live2DResourceSelect';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { ProjectResourceService } from '../services/io/ProjectResourceService';
import { ProjectPathResolver } from '../services/io/ProjectPathResolver';
import { ResourceAuthoringService } from '../services/resource-authoring/ResourceAuthoringService';
import { resolvePerformancePreview } from '../ui/live2d/resolvePerformancePreview';
import { performanceItems } from '../ui/live2d/performanceBrowserModel';

const host = vi.hoisted(() => ({ app: null as unknown }));
vi.mock('../ui/context/AppContext', () => ({ useOptionalApp: () => host.app }));
const roots: string[] = [];
afterEach(async () => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); host.app = null;
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

const files: IFileAccess = {
  readFile: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readAsset: async file => ({ path: file, data: await fs.readFile(file, 'utf8') }),
  readBinaryFile: async file => ({ path: file, data: Uint8Array.from(await fs.readFile(file)).buffer }),
  writeFile: async (file, data) => { await fs.writeFile(file, data); },
  writeBinaryFile: async (file, data) => { await fs.writeFile(file, new Uint8Array(data)); },
  replaceFile: (source, target) => fs.rename(source, target),
  ensureDir: async dir => { await fs.mkdir(dir, { recursive: true }); },
  copyFile: (source, target) => fs.copyFile(source, target),
  readDir: async dir => (await fs.readdir(dir, { withFileTypes: true })).map(entry => ({ name: entry.name, path: path.join(dir, entry.name), isDirectory: entry.isDirectory() })),
  exists: async file => fs.access(file).then(() => true, () => false),
  realpath: file => fs.realpath(file), join: async (...parts) => path.join(...parts),
  dirname: async file => path.dirname(file), basename: async file => path.basename(file), extname: async file => path.extname(file),
  showOpenDialog: async () => null, showSaveDialog: async () => null,
};
const motion = JSON.stringify({ Version: 3, Meta: { Duration: 2, Fps: 30 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 2, 10] }] });
const expression = JSON.stringify({ Type: 'Live2D Expression', Parameters: [{ Id: 'ParamAngleX', Value: 1, Blend: 'Add' }] });
function chooseOption(control: HTMLElement, label: string) {
  fireEvent.click(control);
  fireEvent.click(screen.getByRole('option', { name: label }));
}
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'performance-ui-')); roots.push(root);
  const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  const source = 'source.model3.json';
  await fs.writeFile(path.join(projectRoot, source), JSON.stringify({ Version: 3, FileReferences: { Motions: { 'cast/alice/wave': [{ File: 'wave.motion3.json', FadeInTime: 0.25 }] } } }));
  await fs.writeFile(path.join(projectRoot, 'wave.motion3.json'), motion);
  await fs.writeFile(path.join(projectRoot, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: {} }));
  const resolve = async (reference: string) => path.isAbsolute(reference) ? reference : path.join(projectRoot, reference);
  const templates = new TemplatePackageCatalog();
  const userRoot = path.join(root, 'user'); await fs.mkdir(userRoot);
  const discovery = new TemplatePackageDiscovery(files);
  templates.setRefreshHandler(async () => {
    const result = await discovery.discoverFromLibraryRoots({ libraryRoots: [userRoot, projectRoot], projectRoot });
    templates.setPackages(result.packages);
  });
  const annotations = new TemplatePerformanceProfileAuthoringService(files, templates, { getProjectRoot: () => projectRoot, getAuthoringRoot: async () => userRoot });
  const open = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }));
  const save = vi.fn(async () => ({ canceled: true, filePath: '' }));
  vi.stubGlobal('aeonStageryAPI', { app: { getUserDataPath: async () => userRoot }, dialog: { showOpen: open, showSave: save } });
  const packages = new PerformancePackageService(files, {
    getProjectRoot: () => projectRoot,
    getLibraryRoot: async () => userRoot,
    resolveForRead: resolve,
    catalog: templates,
  });
  const document: CurrentSceneDocument = { schemaVersion: 5, sceneId: 'test', meta: { title: 'Test', characters: [
    { id: 'hero', name: 'Hero', model: 'target.model3.json' }, { id: 'donor', name: 'Donor', model: source },
  ] }, statements: [{ id: 'perform', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } }] };
  const project: ProjectState = { rootPath: projectRoot, projectFilePath: path.join(projectRoot, 'project.json'), metadata: {
    projectId: 'test', name: 'Test', projectVersion: 2, createdAt: '', updatedAt: '', defaultSceneId: 'test',
    scenes: [{ id: 'test', name: 'Test', path: 'test.scene.json' }], assetRoots: DEFAULT_PROJECT_ASSET_ROOTS,
  } };
  const subscribe = () => () => {};
  const reports: PreparedPerformance[] = [];
  const projectResources = new ProjectResourceService(files, new ProjectPathResolver(), () => [], () => project);
  const resourceAuthoring = new ResourceAuthoringService(files, projectResources, templates);
  const discover = vi.spyOn(resourceAuthoring, 'discoverPerformanceFiles').mockImplementation((include = false) => discoverExternalPerformanceFiles([
    { key: { kind: 'live2dMotion', name: 'independent' }, namespace: 'project', portablePath: 'wave.motion3.json', source: 'convention' },
  ], files, async () => path.join(projectRoot, 'wave.motion3.json'), include));
  host.app = { stores: { document: { subscribe, getCurrentSceneDocumentView: () => document } }, services: {
    fileAccess: files, performancePackages: packages, templatePackages: templates, templatePerformanceProfiles: annotations,
    projectWorkspace: { subscribe, getCurrentProject: () => project },
    projectResources, resourceAuthoring, getPerformanceReports: () => reports,
  } };
  const query = () => new Live2DPerformanceCatalog(files, resolve).query({ context: new PerformanceSceneContext(document), purpose: 'browse', locator: { kind: 'statement', statementId: 'perform' }, profileProvider: createPerformanceProfileProviderFromTemplatePackages(templates.getPackages()) });
  return { root, projectRoot, userRoot, source, packages, templates, annotations, project, document, reports, discover, projectResources, resourceAuthoring, open, save, query };
}

describe('package editor and Inspector integration', () => {
  it.each(['motion', 'expression'] as const)('preserves per-role grouping for other-role native %s under the native source', async kind => {
    const f = await fixture();
    const nativeKeys = ['a/smile', 'b/smile', 'b/wave'];
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: {
      Motions: Object.fromEntries(nativeKeys.map(key => [key, [{ File: 'wave.motion3.json' }]])),
      Expressions: nativeKeys.map(key => ({ Name: key, File: 'wave.exp3.json' })),
    } }));
    await fs.writeFile(path.join(f.projectRoot, 'wave.exp3.json'), expression);
    f.document.meta.characters![0] = { id: 'hero', name: 'a', model: f.source };
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    await f.packages.bindModelOwner(f.source, 'a');
    const context = new PerformanceSceneContext(f.document);
    const catalog = new Live2DPerformanceCatalog(files, async reference => path.join(f.projectRoot, reference), undefined, f.packages);
    const snapshot = await catalog.query({ context, locator: { kind: 'statement', statementId: 'perform' } });
    const items = performanceItems(snapshot, f.source, undefined, false, 'a').filter(item => item.kind === kind);
    const nativeItems = items.filter(item => !item.namespace);
    expect(nativeItems.map(item => item.sourceKey).sort()).toEqual(nativeKeys);
    expect(nativeItems.find(item => item.sourceKey === 'a/smile')?.group).toBe('当前角色');
    expect(nativeItems.filter(item => item.sourceKey?.startsWith('b/')).map(item => item.group)).toEqual(['b', 'b']);

    const change = vi.fn();
    function Inspector() {
      const { targetModelPath, performanceCatalog } = useCharacterModelData(context, { kind: 'statement', statementId: 'perform' });
      return <Live2DResourceSelect character={f.document.meta.characters![0]} modelPath={targetModelPath} kind={kind} value="" onChange={change} performanceCatalog={performanceCatalog} />;
    }
    render(<Inspector />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: /模型自带/ }));
    fireEvent.click(screen.getByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: 'b (2)' }));
    fireEvent.click(screen.getByTitle('b/smile'));
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith('b/smile'));
    expect(await f.packages.resolve(f.source, kind, 'b/smile')).toMatchObject({ external: false, sourceKey: 'b/smile' });
  });

  it.each(['motion', 'expression'] as const)('keeps native %s selectable after adopting a package with the same source key', async kind => {
    const f = await fixture();
    const key = 'cast/alice/wave';
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: {
      Motions: { [key]: [{ File: 'wave.motion3.json' }] },
      Expressions: [{ Name: key, File: 'wave.exp3.json' }],
    } }));
    await fs.writeFile(path.join(f.projectRoot, 'wave.exp3.json'), expression);
    f.document.meta.characters![0] = { id: 'hero', name: 'alice', model: f.source };
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    const context = new PerformanceSceneContext(f.document);
    const catalog = new Live2DPerformanceCatalog(files, async reference => path.join(f.projectRoot, reference), undefined, f.packages);
    const snapshot = await catalog.query({ context, locator: { kind: 'statement', statementId: 'perform' } });
    expect(snapshot.entries).toContainEqual(expect.objectContaining({ identity: { model: f.source, kind, key }, status: 'selectable' }));
    const items = performanceItems(snapshot, f.source, undefined, false, 'alice').filter(item => item.kind === kind);
    expect(items.map(item => item.key)).toEqual(expect.arrayContaining([key, 'shared@cast/alice:wave']));
    const native = items.find(item => item.key === key)!;
    expect(native.namespace).toBeFalsy();
    expect(native.declaration?.file?.reference).toBe(kind === 'motion' ? 'wave.motion3.json' : 'wave.exp3.json');

    const change = vi.fn();
    function Inspector() {
      const { targetModelPath, performanceCatalog } = useCharacterModelData(context, { kind: 'statement', statementId: 'perform' });
      return <Live2DResourceSelect character={f.document.meta.characters![0]} modelPath={targetModelPath} kind={kind} value="" onChange={change} performanceCatalog={performanceCatalog} />;
    }
    render(<Inspector />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: /模型自带/ }));
    fireEvent.click(screen.getByRole('button', { name: 'wave' }));
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(key));
    expect(await f.packages.resolve(f.source, kind, key)).toMatchObject({ external: false, sourceKey: key });

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: 'wave' }));
    await waitFor(() => expect(change).toHaveBeenLastCalledWith('shared@cast/alice:wave'));
    expect(await f.packages.resolve(f.source, kind, change.mock.lastCall![0])).toMatchObject({ external: true, namespace: 'shared', sourceKey: key });
  });

  it('feeds adopted short names and preview-only independent files through the real Inspector hook', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination); await f.packages.bindModelOwner('target.model3.json', 'cast/alice');
    const context = new PerformanceSceneContext(f.document);
    const change = vi.fn();
    function Inspector() {
      const { targetModelPath, performanceCatalog } = useCharacterModelData(context, { kind: 'statement', statementId: 'perform' });
      return <Live2DResourceSelect modelPath={targetModelPath} kind="motion" value="" onChange={change} performanceCatalog={performanceCatalog} />;
    }
    render(<Inspector />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: 'wave' }));
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith('wave'));
    fireEvent.click(screen.getByRole('combobox'));
    await screen.findByRole('button', { name: 'wave' });
    expect(screen.queryByRole('button', { name: /独立文件/ })).not.toBeInTheDocument();
    expect(f.discover).not.toHaveBeenCalled();
  });

  it('reads file information on demand with declaration fades and preserves native playback for native short names', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    await f.packages.bindModelOwner('target.model3.json', 'cast/alice');
    await f.packages.bindModelOwner(f.source, 'cast/alice');
    const services = { fileAccess: files, performancePackages: f.packages, projectResources: f.projectResources, resourceAuthoring: f.resourceAuthoring };
    const base = { id: 'wave', key: 'wave', name: 'wave', model: 'target.model3.json', kind: 'motion' as const, group: '当前角色', source: '动作包' };
    const packaged = await resolvePerformancePreview(base, services);
    expect(packaged.metadata).toMatchObject({ durationSeconds: 2, fadeInSeconds: 0.25, parameterIds: ['ParamAngleX'] });
    expect(packaged.resource?.metadata?.fadeIn).toBe(0.25);
    const native = await resolvePerformancePreview({ ...base, model: f.source }, services);
    expect(native.key).toBe('cast/alice/wave');
    expect(native.resource).toBeUndefined();
    const independent = (await f.discover()).entries[0];
    const external = await resolvePerformancePreview({ ...base, external: independent, browseOnly: true }, services);
    expect(external.resource?.metadata?.requiredParameterIds).toEqual(['ParamAngleX']);
    expect(external.metadata?.durationSeconds).toBe(2);
  });

  async function groupedModel(f: Awaited<ReturnType<typeof fixture>>) {
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: {
      Motions: { 'haru/wave': [{ File: 'wave.motion3.json' }], 'haru/nod': [{ File: 'wave.motion3.json' }], 'natsu/wave': [{ File: 'wave.motion3.json' }] },
      Expressions: [{ Name: 'haru/smile', File: 'smile.exp3.json' }, { Name: 'natsu/frown', File: 'smile.exp3.json' }],
    } }));
    await fs.writeFile(path.join(f.projectRoot, 'smile.exp3.json'), expression);
  }
  async function createPackage(name: string) {
    fireEvent.change(await screen.findByRole('textbox', { name: '动作包名称' }), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: '创建动作包' }));
  }
  async function createRole(name: string) {
    fireEvent.change(await screen.findByRole('textbox', { name: '角色名' }), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: '创建角色' }));
  }
  async function chooseModel(f: Awaited<ReturnType<typeof fixture>>) {
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(f.projectRoot, f.source)] });
    fireEvent.click(screen.getByRole('button', { name: '选择模型并添加…' }));
    await screen.findByRole('button', { name: '添加 haru/wave' });
  }

  it('collects a prefix and borrowed expressions into an independent character and publishes only on Save', async () => {
    const f = await fixture(); await groupedModel(f);
    const modelBefore = await fs.readFile(path.join(f.projectRoot, f.source), 'utf8');
    const discovery = vi.spyOn(f.resourceAuthoring, 'discoverProjectModels');
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('初始动作包');
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await screen.findByRole('alert');
    expect((await f.packages.readState()).packages).toEqual([]);
    await createRole('春日');
    expect(screen.getByRole('textbox', { name: '动作包名称' })).toHaveValue('初始动作包');
    await chooseModel(f);
    chooseOption(screen.getByRole('combobox', { name: '按目录筛选' }), 'haru/');
    fireEvent.click(screen.getByRole('checkbox', { name: '全选待添加项' }));
    fireEvent.click(screen.getByRole('button', { name: '添加到角色' }));
    expect(within(screen.getByRole('grid', { name: '已添加列表' })).getAllByRole('row')).toHaveLength(3);
    chooseOption(screen.getByRole('combobox', { name: '按目录筛选' }), 'natsu/');
    fireEvent.click(screen.getByRole('button', { name: '添加 natsu/wave' }));
    expect(within(screen.getByRole('grid', { name: '已添加列表' })).getAllByRole('row')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: '添加 natsu/frown' }));
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    expect(screen.queryByRole('grid', { name: '待添加列表' })).not.toBeInTheDocument();
    expect(screen.getByRole('grid', { name: '已收录列表' })).toHaveAttribute('aria-rowcount', '4');
    fireEvent.change(screen.getByRole('textbox', { name: '动作包名称' }), { target: { value: '日常动作' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择已收录 haru/wave' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'haru/wave 的说明' }), { target: { value: '挥手打招呼' } });
    expect((await f.packages.readState()).packages).toEqual([]);
    expect(discovery).not.toHaveBeenCalled(); expect(f.discover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const saved = await f.packages.createReadSession();
    expect(saved.manifests[0].template).toMatchObject({ name: '日常动作' });
    expect(saved.manifests[0].performanceResources?.roles).toEqual([{ name: '春日' }]);
    expect(saved.manifests[0].performanceResources?.entries).toHaveLength(4);
    expect(saved.manifests[0].performanceResources?.entries.every(entry => entry.owner === '春日')).toBe(true);
    expect(saved.manifests[0].performanceResources?.entries.find(entry => entry.sourceKey === 'haru/wave')?.description).toBe('挥手打招呼');
    fireEvent.click(screen.getByRole('button', { name: '从模型添加' }));
    expect(screen.getByRole('grid', { name: '待添加列表' })).toHaveAttribute('aria-rowcount', '1');
    expect((await f.packages.readState()).rolePerformances).toBeUndefined();
    expect(await fs.readFile(path.join(f.projectRoot, f.source), 'utf8')).toBe(modelBefore);
  });

  it('moves a multi-selection by dragging in both directions and preserves edited descriptions when recollected', async () => {
    const f = await fixture(); await groupedModel(f);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('春日合集'); await createRole('春日'); await chooseModel(f);
    const source = screen.getByRole('grid', { name: '待添加列表' });
    const collected = screen.getByRole('grid', { name: '已添加列表' });
    const payload = new Map<string, string>();
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: (key: string, value: string) => payload.set(key, value), getData: (key: string) => payload.get(key) ?? '' };
    fireEvent.drop(collected, { dataTransfer });
    expect(collected).toHaveAttribute('aria-rowcount', '0');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 haru/wave' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 haru/nod' }));
    const wave = screen.getByRole('checkbox', { name: '选择 haru/wave' }).closest('[role="row"]')!;
    fireEvent.dragStart(wave, { dataTransfer });
    expect(fireEvent.dragOver(collected, { dataTransfer })).toBe(false);
    fireEvent.drop(collected, { dataTransfer });
    expect(source).toHaveAttribute('aria-rowcount', '3');
    expect(collected).toHaveAttribute('aria-rowcount', '2');
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择已收录 haru/wave' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'haru/wave 的说明' }), { target: { value: '挥手打招呼' } });
    fireEvent.click(screen.getByRole('button', { name: '从模型添加' }));
    const sourceAgain = screen.getByRole('grid', { name: '待添加列表' });
    const collectedAgain = screen.getByRole('grid', { name: '已添加列表' });
    fireEvent.click(screen.getByRole('checkbox', { name: '全选已添加项' }));
    fireEvent.dragStart(screen.getByRole('checkbox', { name: '选择已添加 haru/wave' }).closest('[role="row"]')!, { dataTransfer });
    fireEvent.dragOver(sourceAgain, { dataTransfer });
    fireEvent.drop(sourceAgain, { dataTransfer });
    expect(collectedAgain).toHaveAttribute('aria-rowcount', '0');
    expect(sourceAgain).toHaveAttribute('aria-rowcount', '5');
    chooseOption(screen.getByRole('combobox', { name: '按目录筛选' }), 'haru/');
    fireEvent.click(screen.getByRole('checkbox', { name: '全选待添加项' }));
    fireEvent.click(screen.getByRole('button', { name: '添加到角色' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const manifest = (await f.packages.createReadSession()).manifests[0];
    expect(manifest.performanceResources?.entries).toHaveLength(3);
    expect(manifest.performanceResources?.entries.find(entry => entry.sourceKey === 'haru/wave')?.description).toBe('挥手打招呼');
    fireEvent.click(screen.getByRole('button', { name: '移除 haru/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '添加 haru/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const recollected = (await f.packages.createReadSession()).manifests[0].performanceResources?.entries;
    expect(recollected?.find(entry => entry.sourceKey === 'haru/wave')).toMatchObject({
      id: manifest.performanceResources?.entries.find(entry => entry.sourceKey === 'haru/wave')?.id, description: '挥手打招呼',
    });
  });

  it('limits transfer to visible selections and supports range selection and reverse keyboard transfer', async () => {
    const f = await fixture(); await groupedModel(f);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('春日合集'); await createRole('春日'); await chooseModel(f);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 haru/wave' }));
    chooseOption(screen.getByRole('combobox', { name: '按目录筛选' }), 'natsu/');
    expect(screen.getByRole('button', { name: '添加到角色' })).toBeDisabled();
    const source = screen.getByRole('grid', { name: '待添加列表' });
    fireEvent.keyDown(source, { key: 'a', ctrlKey: true });
    fireEvent.keyDown(source, { key: 'ArrowRight' });
    const collected = screen.getByRole('grid', { name: '已添加列表' });
    expect(collected).toHaveAttribute('aria-rowcount', '2');
    fireEvent.keyDown(collected, { key: 'Home' });
    fireEvent.keyDown(collected, { key: 'ArrowDown', shiftKey: true });
    expect(within(collected).getAllByRole('checkbox').every(box => box instanceof HTMLInputElement && box.checked)).toBe(true);
    fireEvent.keyDown(collected, { key: 'ArrowLeft' });
    expect(collected).toHaveAttribute('aria-rowcount', '0');
    expect(source).toHaveAttribute('aria-rowcount', '2');
    chooseOption(screen.getByRole('combobox', { name: '按目录筛选' }), '全部目录');
    expect(source).toHaveAttribute('aria-rowcount', '5');
  });

  it('groups nested resource keys by their parent role and keeps the automatically selected source model', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: {
      Motions: Object.fromEntries(['mygo/anon/smile01', 'a/b/c/d.json', 'mygo/c/smile01', 'idle']
        .map(key => [key, [{ File: 'wave.motion3.json' }]])),
      Expressions: ['mygo/anon/smile', 'a/b/c/frown'].map(Name => ({ Name, File: 'smile.exp3.json' })),
    } }));
    await fs.writeFile(path.join(f.projectRoot, 'smile.exp3.json'), expression);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    // Retain an earlier model so a missing per-role source choice cannot fall back to the right model.
    await createPackage('先建动作包');
    await createRole('Earlier');
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(f.projectRoot, 'target.model3.json')] });
    fireEvent.click(screen.getByRole('button', { name: '选择模型并添加…' }));
    await screen.findByRole('combobox', { name: '动作来源' });
    fireEvent.click(screen.getByRole('button', { name: '新建动作包' }));
    await createPackage('分组动作包');
    await createRole('anon');
    fireEvent.click(screen.getByRole('button', { name: '从模型添加' }));
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(f.projectRoot, f.source)] });
    fireEvent.click(screen.getByRole('button', { name: '更换模型…' }));
    await screen.findByRole('button', { name: '添加 mygo/anon/smile01' });
    fireEvent.click(screen.getByRole('button', { name: '按目录建角色' }));
    await screen.findByRole('grid', { name: '已收录列表' });
    fireEvent.click(screen.getByRole('button', { name: '从模型添加' }));
    fireEvent.click(await screen.findByRole('button', { name: '移除 mygo/anon/smile01' }));
    fireEvent.click(screen.getByRole('button', { name: '添加 mygo/anon/smile01' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());

    const manifest = (await f.packages.createReadSession()).manifests.find(item => item.performanceResources?.entries.length);
    expect(manifest?.performanceResources?.roles).toEqual([{ name: 'anon' }, { name: 'c' }]);
    expect(manifest?.performanceResources?.entries.map(({ kind, owner, name, sourceKey }) => ({ kind, owner, name, sourceKey }))).toEqual(expect.arrayContaining([
      { kind: 'motion', owner: 'anon', name: 'smile01', sourceKey: 'mygo/anon/smile01' },
      { kind: 'motion', owner: 'c', name: 'd.json', sourceKey: 'a/b/c/d.json' },
      { kind: 'motion', owner: 'c', name: 'smile01', sourceKey: 'mygo/c/smile01' },
      { kind: 'motion', owner: undefined, name: 'idle', sourceKey: 'idle' },
      { kind: 'expression', owner: 'anon', name: 'smile', sourceKey: 'mygo/anon/smile' },
      { kind: 'expression', owner: 'c', name: 'frown', sourceKey: 'a/b/c/frown' },
    ]));
    expect(manifest?.performanceResources?.entries).toHaveLength(6);
    await expect(f.packages.resolve('target.model3.json', 'motion', `${manifest?.template.id}@c:d.json`))
      .resolves.toMatchObject({ external: true, sourceKey: 'a/b/c/d.json' });
  });

  it('automatically creates package characters, reopens and exports them without their source model', async () => {
    const f = await fixture(); await groupedModel(f);
    const first = render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('双角色动作包');
    await createRole('haru');
    await chooseModel(f);
    fireEvent.click(screen.getByRole('button', { name: '按目录建角色' }));
    await screen.findByRole('grid', { name: '已收录列表' });
    expect(screen.queryByRole('grid', { name: '待添加列表' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const session = await f.packages.createReadSession();
    expect(session.manifests[0].performanceResources?.roles?.map(role => role.name)).toEqual(['haru', 'natsu']);
    expect(session.manifests[0].performanceResources?.entries).toHaveLength(5);
    await fs.unlink(path.join(f.projectRoot, f.source));
    await fs.unlink(path.join(f.projectRoot, 'wave.motion3.json'));
    await fs.unlink(path.join(f.projectRoot, 'smile.exp3.json'));
    first.unmount();
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'natsu' }));
    expect(screen.queryByRole('grid', { name: '待添加列表' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择已收录 natsu/frown' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'natsu/frown 的说明' }), { target: { value: '不满地皱眉' } });
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    f.save.mockResolvedValueOnce({ canceled: false, filePath: path.join(f.root, 'actions.zip') });
    fireEvent.click(screen.getByRole('button', { name: '导出 ZIP' }));
    await waitFor(async () => expect((await fs.stat(path.join(f.root, 'actions.zip'))).size).toBeGreaterThan(0));
    const archive = await JSZip.loadAsync(await fs.readFile(path.join(f.root, 'actions.zip')));
    const manifest = JSON.parse(await archive.file('manifest.v2.json')!.async('string'));
    expect(manifest.performanceResources.roles).toEqual([{ name: 'haru' }, { name: 'natsu' }]);
    expect(manifest.performanceResources.entries.find((entry: { sourceKey: string }) => entry.sourceKey === 'natsu/frown').description).toBe('不满地皱眉');
    expect(Object.keys(archive.files).filter(file => /resources\/.+\.(json|mtn)$/.test(file))).toHaveLength(2);
  });

  it('keeps separate package drafts when switching and saves both through the fixed footer', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'cast/alice/wave 的说明' }), { target: { value: 'Existing draft' } });
    fireEvent.click(screen.getByRole('button', { name: '新建动作包' }));
    await createPackage('Second');
    await createRole('新增角色');
    chooseOption(screen.getByRole('combobox', { name: '当前动作包' }), 'Shared · 未保存');
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const saved = await f.packages.createReadSession();
    expect(saved.manifests.map(manifest => manifest.template.name)).toEqual(['Shared', 'Second']);
    expect(saved.manifests[0].performanceResources?.entries[0].description).toBe('Existing draft');
    expect(saved.manifests[1].performanceResources?.roles).toEqual([{ name: '新增角色' }]);
  });

  it('keeps package histories separate, coalesces typing, and publishes keyboard-saved undo results', async () => {
    const f = await fixture(); await groupedModel(f);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('春日动作包'); await createRole('春日'); await chooseModel(f);
    fireEvent.click(screen.getByRole('button', { name: '添加 haru/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    const description = screen.getByRole('textbox', { name: 'haru/wave 的说明' });
    fireEvent.change(description, { target: { value: '挥手' } });
    fireEvent.change(description, { target: { value: '挥手打招呼' } });
    const grid = screen.getByRole('grid', { name: '已收录列表' });
    // Text editing shortcuts must not consume the package's history.
    expect(fireEvent.keyDown(description, { key: 'z', ctrlKey: true })).toBe(true);
    fireEvent.keyDown(grid, { key: 'z', ctrlKey: true });
    expect(description).toHaveValue('');
    fireEvent.keyDown(grid, { key: 'z', metaKey: true, shiftKey: true });
    expect(description).toHaveValue('挥手打招呼');
    fireEvent.click(screen.getByRole('button', { name: '新建动作包' }));
    await createPackage('夏日动作包'); await createRole('夏日');
    chooseOption(screen.getByRole('combobox', { name: '当前动作包' }), '春日动作包 · 未保存');
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByRole('textbox', { name: 'haru/wave 的说明' })).toHaveValue('');
    chooseOption(screen.getByRole('combobox', { name: '当前动作包' }), '夏日动作包 · 未保存');
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    chooseOption(screen.getByRole('combobox', { name: '当前动作包' }), '春日动作包 · 未保存');
    chooseOption(screen.getByRole('combobox', { name: '当前动作包' }), '新动作包');
    fireEvent.click(screen.getByRole('button', { name: '重做' }));
    fireEvent.click(screen.getByRole('button', { name: '重做' }));
    expect(screen.getByRole('button', { name: '夏日', pressed: true })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Live2D 动作' }), { key: 's', ctrlKey: true });
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const saved = await f.packages.createReadSession();
    expect(saved.manifests.map(manifest => manifest.template.name)).toEqual(['春日动作包', '夏日动作包']);
    expect(saved.manifests[0].performanceResources?.entries[0]).toMatchObject({ sourceKey: 'haru/wave', owner: '春日' });
    expect(saved.manifests[0].performanceResources?.entries[0].description).toBeUndefined();
    expect(screen.getByRole('button', { name: '撤销' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '重做' })).toBeDisabled();
  });

  it('renames roles without changing resource identities and undoes removal before saving', async () => {
    const f = await fixture(); await groupedModel(f);
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    const before = (await f.packages.createReadSession()).manifests[0].performanceResources!;
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'haru' }));
    fireEvent.click(screen.getByRole('button', { name: '重命名角色' }));
    const input = screen.getByRole('textbox', { name: '新角色名' });
    fireEvent.change(input, { target: { value: 'natsu' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(screen.getByRole('button', { name: 'haru', pressed: true })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '春日' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    fireEvent.click(screen.getByRole('button', { name: '移除角色' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确定移除' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const after = (await f.packages.createReadSession()).manifests[0].performanceResources!;
    expect(after.roles).toEqual([{ name: '春日' }, { name: 'natsu' }]);
    expect(after.entries).toEqual(before.entries.map(entry => entry.owner === 'haru' ? { ...entry, owner: '春日' } : entry));
  });

  it('filters missing descriptions without interrupting typing and searches saved meanings', async () => {
    const f = await fixture(); await groupedModel(f);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('春日合集'); await createRole('春日'); await chooseModel(f);
    fireEvent.click(screen.getByRole('button', { name: '添加 haru/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '添加 haru/nod' }));
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    const collected = screen.getByRole('grid', { name: '已收录列表' });
    chooseOption(screen.getByRole('combobox', { name: '按说明筛选' }), '未写说明（2）');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择已收录 haru/nod' }));
    const description = screen.getByRole('textbox', { name: 'haru/nod 的说明' });
    fireEvent.focus(description);
    fireEvent.change(description, { target: { value: '点头表示同意' } });
    expect(collected).toHaveAttribute('aria-rowcount', '2');
    expect(description).toHaveValue('点头表示同意');
    fireEvent.blur(description);
    expect(collected).toHaveAttribute('aria-rowcount', '1');
    expect(within(collected).getByRole('checkbox', { name: '选择已收录 haru/wave' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索已收录项' }), { target: { value: '同意' } });
    expect(collected).toHaveAttribute('aria-rowcount', '1');
    expect(within(collected).getByRole('checkbox', { name: '选择已收录 haru/nod' })).toBeInTheDocument();
    const foundDescription = screen.getByRole('textbox', { name: 'haru/nod 的说明' });
    fireEvent.focus(foundDescription);
    fireEvent.change(foundDescription, { target: { value: '点头回应' } });
    expect(collected).toHaveAttribute('aria-rowcount', '1');
    expect(foundDescription).toHaveValue('点头回应');
    fireEvent.blur(foundDescription);
    expect(collected).toHaveAttribute('aria-rowcount', '0');
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const saved = (await f.packages.createReadSession()).manifests[0].performanceResources?.entries;
    expect(saved).toHaveLength(2);
    expect(saved?.find(entry => entry.sourceKey === 'haru/nod')?.description).toBe('点头回应');
  });

  it('retains a renamed draft when a saved scene references its owner and permits undo and retry', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    f.project.metadata.scenes.push({ id: 'other', name: 'Other', path: 'other.scene.json' });
    await fs.writeFile(path.join(f.projectRoot, 'other.scene.json'), JSON.stringify({ ...f.document, sceneId: 'other',
      statements: [{ id: 'perform', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: { kind: 'resource', key: 'shared@cast/alice:wave' } } }],
    }));
    const before = await f.packages.readState();
    const save = vi.spyOn(f.packages, 'savePackage');
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '重命名角色' }));
    fireEvent.change(screen.getByRole('textbox', { name: '新角色名' }), { target: { value: '春日' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.getByRole('button', { name: '撤销' })).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
    expect(await f.packages.readState()).toEqual(before);
    expect(screen.getByRole('button', { name: '春日', pressed: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'cast/alice/wave 的说明' }), { target: { value: '挥手打招呼' } });
    expect(screen.getByRole('button', { name: '重做' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    expect((await f.packages.createReadSession()).manifests[0].performanceResources?.entries[0]).toMatchObject({ owner: 'cast/alice', description: '挥手打招呼' });
  });

  it.each(['retry', 'discard'] as const)('retains package drafts on failed publication and supports %s when closing', async outcome => {
    const f = await fixture(); const close = vi.fn();
    render(<PerformanceWorkbench onClose={close} />);
    await createPackage('春日合集'); await createRole('春日');
    const write = vi.spyOn(files, 'replaceFile').mockRejectedValueOnce(new Error('disk full'));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '保存并关闭' }));
    await waitFor(() => expect(write).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: '继续编辑' })).toBeEnabled());
    expect(close).not.toHaveBeenCalled(); expect((await f.packages.readState()).packages).toEqual([]);
    if (outcome === 'retry') {
      fireEvent.click(screen.getByRole('button', { name: '保存并关闭' }));
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect((await f.packages.createReadSession()).manifests[0].performanceResources?.roles).toEqual([{ name: '春日' }]);
    } else {
      fireEvent.click(screen.getByRole('button', { name: '不保存并关闭' }));
      expect(close).toHaveBeenCalledOnce();
      expect((await f.packages.readState()).packages).toEqual([]);
    }
  });

  it('bounds large transfer lists and keeps description edits out of model discovery and file inspection', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: { Motions: Object.fromEntries(
      Array.from({ length: 7001 }, (_, index) => [`haru/motion${index}`, [{ File: 'wave.motion3.json' }]]),
    ) } }));
    const reads = vi.spyOn(files, 'readFile');
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('大动作包');
    await createRole('haru');
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(f.projectRoot, f.source)] });
    fireEvent.click(screen.getByRole('button', { name: '选择模型并添加…' }));
    const list = await screen.findByRole('grid', { name: '待添加列表' });
    await waitFor(() => expect(list).toHaveAttribute('aria-rowcount', '7001'));
    expect(within(list).getAllByRole('row').length).toBeLessThan(100);
    fireEvent.keyDown(list, { key: 'End' });
    fireEvent.keyDown(list, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    const description = await screen.findByRole('textbox', { name: 'haru/motion7000 的说明' });
    const readCount = reads.mock.calls.length;
    fireEvent.change(description, { target: { value: '一个用途' } });
    fireEvent.change(description, { target: { value: '继续编辑用途' } });
    expect(reads.mock.calls).toHaveLength(readCount);
    expect(reads.mock.calls.some(([file]) => file.endsWith('wave.motion3.json'))).toBe(false);
    expect(f.discover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '从模型添加' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '全选待添加项' }));
    fireEvent.click(screen.getByRole('button', { name: '添加到角色' }));
    expect(within(screen.getByRole('grid', { name: '已添加列表' })).getAllByRole('row').length).toBeLessThan(100);
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    expect(within(screen.getByRole('grid', { name: '已收录列表' })).getAllByRole('row').length).toBeLessThan(100);
  }, 15000);

  it('previews a source motion on a separately selected actor through an external resource', async () => {
    const f = await fixture(); await groupedModel(f);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('预览测试包'); await createRole('春日'); await chooseModel(f);
    fireEvent.click(screen.getByRole('button', { name: '预览 haru/wave' }));
    const originalFrame = await screen.findByTitle('动作预览模型');
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [path.join(f.projectRoot, 'target.model3.json')] });
    chooseOption(screen.getByRole('combobox', { name: '预览模型' }), '选择其他模型…');
    await waitFor(() => expect(originalFrame.isConnected).toBe(false));
    const frame = await screen.findByTitle('动作预览模型');
    if (!(frame instanceof HTMLIFrameElement) || !frame.contentWindow) throw new Error('Expected preview frame');
    const send = vi.spyOn(frame.contentWindow, 'postMessage');
    fireEvent.load(frame);
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'live2d-preview:play', modelUrl: expect.stringContaining('target.model3.json'),
      resource: expect.objectContaining({ runtimeFamily: 'cubism3-plus', asset: expect.objectContaining({ source: expect.stringContaining('wave.motion3.json') }) }),
    }), '*'));
    expect((await f.packages.readState()).modelOwners).toEqual({});
    expect((await f.packages.readState()).packages).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '收起预览' }));
    fireEvent.click(screen.getByRole('button', { name: '预览 haru/nod' }));
    const reopened = await screen.findByTitle('动作预览模型');
    if (!(reopened instanceof HTMLIFrameElement) || !reopened.contentWindow) throw new Error('Expected reopened preview frame');
    const replay = vi.spyOn(reopened.contentWindow, 'postMessage');
    fireEvent.load(reopened);
    await waitFor(() => expect(replay).toHaveBeenCalledWith(expect.objectContaining({
      type: 'live2d-preview:play', modelUrl: expect.stringContaining('target.model3.json'),
    }), '*'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: '效果预览' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Live2D 动作' })).toBeInTheDocument();
  });
  it('adds characters to an existing package and returns removed resources to the candidate list', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await screen.findByRole('textbox', { name: '动作包名称' });
    fireEvent.click(screen.getByRole('button', { name: '添加角色' }));
    await createRole('新角色');
    fireEvent.click(screen.getByRole('button', { name: '从当前动作包复用' }));
    fireEvent.click(screen.getByRole('button', { name: '添加 cast/alice/wave' }));
    expect(screen.queryByRole('button', { name: '添加 cast/alice/wave' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '移除 cast/alice/wave' }));
    expect(screen.getByRole('button', { name: '添加 cast/alice/wave' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '添加 cast/alice/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'cast/alice/wave 的说明' }), { target: { value: 'New character wave' } });
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const saved = (await f.packages.createReadSession()).manifests[0];
    expect(saved.performanceResources?.entries.map(entry => entry.owner)).toEqual(['cast/alice', '新角色']);
    expect(saved.performanceResources?.roles).toContainEqual({ name: '新角色' });
    expect(saved.assets?.index).toHaveLength(1);
  });

  it('shares installed packages automatically, changes their order, checks scene uses before removal, and supports re-enabling', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    const installedRoot = path.join(f.root, 'second');
    const installed = await f.packages.createFromModel({ model: f.source, destination: installedRoot, id: 'second', name: 'Second', version: '1.0.0' });
    f.templates.setPackages([{ manifest: installed.manifest, source: { scope: 'user', packageRoot: installedRoot } }]);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    await screen.findByRole('textbox', { name: '动作包名称' });
    fireEvent.click(screen.getByRole('button', { name: '导入与管理' }));
    fireEvent.click(await screen.findByRole('button', { name: '上移 Second' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '下移 Second' })).toBeEnabled());
    expect((await f.packages.createReadSession()).manifests.map(item => item.template.id)).toEqual(['second', 'shared']);
    f.document.statements = [{ id: 'perform', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: { kind: 'resource', key: 'shared@cast/alice:wave' } } }];
    const manager = screen.getByRole('region', { name: '动作包管理' });
    const shared = within(manager).getByRole('button', { name: '上移 Shared' }).closest('li')!;
    fireEvent.click(within(shared).getByRole('button', { name: '从项目移除' }));
    await screen.findByRole('alert');
    expect((await f.packages.createReadSession()).manifests).toHaveLength(2);
    const second = within(manager).getByRole('button', { name: '下移 Second' }).closest('li')!;
    fireEvent.click(within(second).getByRole('button', { name: '从项目移除' }));
    await waitFor(async () => expect((await f.packages.createReadSession()).manifests.map(item => item.template.id)).toEqual(['shared']));
    fireEvent.click(await screen.findByRole('button', { name: '重新启用' }));
    await waitFor(async () => expect((await f.packages.createReadSession()).manifests.map(item => item.template.id)).toEqual(['shared', 'second']));
  });

  it('creates a motion pack without an open project and reuses it across another project in workbench and Inspector', async () => {
    const f = await fixture(); await groupedModel(f);
    let activeProject: ProjectState | null = null;
    const projectBRoot = path.join(f.root, 'project-b'); await fs.mkdir(projectBRoot);
    await fs.writeFile(path.join(projectBRoot, 'target-b.model3.json'), JSON.stringify({ Version: 3, FileReferences: {} }));
    const projectB: ProjectState = {
      rootPath: projectBRoot,
      projectFilePath: path.join(projectBRoot, 'project.json'),
      metadata: {
        projectId: 'project-b', name: 'Project B', projectVersion: 2, createdAt: '', updatedAt: '',
        defaultSceneId: 'main', scenes: [{ id: 'main', name: 'Main', path: 'main.scene.json' }],
        assetRoots: DEFAULT_PROJECT_ASSET_ROOTS,
      },
    };
    const projectBDoc: CurrentSceneDocument = {
      schemaVersion: 5, sceneId: 'main',
      meta: { title: 'Main', characters: [{ id: 'hero', name: '春日', model: 'target-b.model3.json' }] },
      statements: [{ id: 'perform', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } }],
    };
    const resolveForActive = async (reference: string) => {
      if (path.isAbsolute(reference)) return reference;
      return path.join(activeProject?.rootPath ?? f.projectRoot, reference);
    };
    const sharedPackages = new PerformancePackageService(files, {
      getProjectRoot: () => activeProject?.rootPath ?? null,
      getLibraryRoot: async () => f.userRoot,
      resolveForRead: resolveForActive,
      catalog: f.templates,
    });
    const projectResources = new ProjectResourceService(files, new ProjectPathResolver(), () => [], () => activeProject);
    const resourceAuthoring = new ResourceAuthoringService(files, projectResources, f.templates);
    const subscribe = () => () => {};
    host.app = {
      stores: { document: { subscribe, getCurrentSceneDocumentView: () => projectBDoc } },
      services: {
        fileAccess: files, performancePackages: sharedPackages, templatePackages: f.templates,
        projectWorkspace: { subscribe, getCurrentProject: () => activeProject },
        projectResources, resourceAuthoring, getPerformanceReports: () => [],
      },
    };

    // 1. Create and export a motion pack with NO open project.
    const homeRender = render(<PerformanceWorkbench onClose={vi.fn()} />);
    await createPackage('跨项目共享包');
    await createRole('春日');
    await chooseModel(f);
    fireEvent.click(screen.getByRole('button', { name: '添加 haru/wave' }));
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    f.save.mockResolvedValueOnce({ canceled: false, filePath: path.join(f.root, 'no-project.zip') });
    fireEvent.click(screen.getByRole('button', { name: '导出 ZIP' }));
    await waitFor(async () => expect((await fs.stat(path.join(f.root, 'no-project.zip'))).size).toBeGreaterThan(0));
    homeRender.unmount();

    // 2. Switch to Project B and verify the motion pack is immediately available in both workbench and Inspector.
    activeProject = projectB;
    const workbenchB = render(<PerformanceWorkbench onClose={vi.fn()} projectName="Project B" />);
    expect(await screen.findByRole('textbox', { name: '动作包名称' })).toHaveValue('跨项目共享包');
    workbenchB.unmount();

    const contextB = new PerformanceSceneContext(projectBDoc);
    const change = vi.fn();
    function InspectorB() {
      const { targetModelPath, performanceCatalog } = useCharacterModelData(contextB, { kind: 'statement', statementId: 'perform' });
      return <Live2DResourceSelect character={projectBDoc.meta.characters![0]} modelPath={targetModelPath} kind="motion" value="" onChange={change} performanceCatalog={performanceCatalog} />;
    }
    render(<InspectorB />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: 'wave' }));
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/@春日:wave$/)));
  });

  it('opens saved packages in the three-column edit view, jumps across missing descriptions, and moves entries between roles', async () => {
    const f = await fixture(); await groupedModel(f);
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    render(<PerformanceWorkbench onClose={vi.fn()} />);
    const grid = await screen.findByRole('grid', { name: '已收录列表' });
    expect(grid).toHaveAttribute('aria-rowcount', '3');
    expect(screen.queryByRole('grid', { name: '待添加列表' })).not.toBeInTheDocument();
    // Moving haru/wave to natsu collides with natsu/wave and must be rejected without mutating.
    chooseOption(screen.getByRole('combobox', { name: '所属角色' }), 'natsu');
    await screen.findByRole('alert');
    expect(grid).toHaveAttribute('aria-rowcount', '3');
    // Stepping to the next undocumented entry moves focus to haru/nod, which can move cleanly to natsu.
    fireEvent.click(screen.getByRole('button', { name: '下一条未写' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'haru/nod 的说明' }), { target: { value: '轻点头' } });
    chooseOption(screen.getByRole('combobox', { name: '所属角色' }), 'natsu');
    expect(grid).toHaveAttribute('aria-rowcount', '2');
    fireEvent.click(screen.getByRole('button', { name: '保存动作包' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出 ZIP' })).toBeEnabled());
    const saved = (await f.packages.createReadSession()).manifests[0].performanceResources?.entries ?? [];
    expect(saved.find(entry => entry.sourceKey === 'haru/nod')).toMatchObject({ owner: 'natsu', description: '轻点头' });
  });

});
