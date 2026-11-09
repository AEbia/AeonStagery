/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { createLoadedTemplatePackage } from '../services/template-package/TemplatePackageLoader';
import { parseTemplatePackageManifest } from '../services/template-package/TemplatePackageManifest';
import { discoverExternalPerformanceFiles } from '../services/live2d/ExternalPerformanceFiles';
import * as toast from '../ui/Toast';
import { PerformanceResourcesSettings } from '../ui/live2d/PerformanceResourcesSettings';
import { useCharacterModelData } from '../ui/timeline/inspector/useModelData';
import { Live2DResourceSelect } from '../ui/timeline/inspector/Live2DResourceSelect';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { ProjectResourceService } from '../services/io/ProjectResourceService';
import { ProjectPathResolver } from '../services/io/ProjectPathResolver';
import { ResourceAuthoringService } from '../services/resource-authoring/ResourceAuthoringService';
import { resolvePerformancePreview } from '../ui/live2d/resolvePerformancePreview';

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
  const packages = new PerformancePackageService(files, { getProjectRoot: () => projectRoot, resolveForRead: resolve, catalog: templates });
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
  return { root, projectRoot, userRoot, source, packages, templates, annotations, document, reports, discover, projectResources, resourceAuthoring, open, save, query };
}

describe('Live2D resource settings with persisted package services', () => {
  it.each(['动作', '表情'])('collects both resource kinds from the model while browsing %s', async kind => {
    const f = await fixture();
    const modelPath = path.join(f.projectRoot, f.source);
    const model = JSON.stringify({ Version: 3, FileReferences: {
      Motions: { 'cast/alice/wave': [{ File: 'wave.motion3.json' }], 'cast/bob/wave': [{ File: 'wave.motion3.json' }] },
      Expressions: [{ Name: 'cast/alice/smile', File: 'smile.exp3.json' }, { Name: 'cast/bob/smile', File: 'smile.exp3.json' }],
    } });
    await fs.writeFile(modelPath, model);
    await fs.writeFile(path.join(f.projectRoot, 'smile.exp3.json'), expression);
    render(<PerformanceResourcesSettings />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    await screen.findAllByRole('option', { name: 'wave' });
    fireEvent.click(within(screen.getByRole('group', { name: '资源类型' })).getByRole('button', { name: kind }));
    fireEvent.click(screen.getByRole('button', { name: /收录为动作包/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认收录' }));
    await waitFor(async () => expect((await f.packages.readState()).packages).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('combobox', { name: '浏览来源' })).toHaveTextContent('动作包'));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新资源' })).toBeEnabled());
    const adopted = (await f.packages.readState()).packages[0];
    const manifest = parseTemplatePackageManifest(JSON.parse(await fs.readFile(path.join(f.projectRoot, adopted.manifest), 'utf8')));
    const entries = manifest.performanceResources!.entries;
    expect(entries).toHaveLength(4);
    for (const owner of ['cast/alice', 'cast/bob']) {
      expect(entries).toContainEqual(expect.objectContaining({ kind: 'motion', owner, name: 'wave', sourceKey: `${owner}/wave` }));
      expect(entries).toContainEqual(expect.objectContaining({ kind: 'expression', owner, name: 'smile', sourceKey: `${owner}/smile` }));
      const selected = await f.packages.resolve('target.model3.json', 'expression', `${adopted.id}@${owner}:smile`);
      expect(selected).toMatchObject({ external: true, sourceKey: `${owner}/smile` });
    }
    const entry = entries.find(item => item.kind === 'expression')!;
    expect(entry.files[0].format).toBe('cubism3-expression');
    expect(await fs.readFile(path.join(f.projectRoot, path.dirname(adopted.manifest), entry.files[0].file), 'utf8')).toBe(expression);
    expect(await fs.readFile(modelPath, 'utf8')).toBe(model);
  });

  it('collects mixed roles, reassigns selected motions, and selects the displayed role package ahead of native motions', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: { Motions: {
      'cast/alice/wave': [{ File: 'wave.motion3.json' }], 'cast/alice/greet': [{ File: 'wave.motion3.json' }],
      'cast/bob/wave': [{ File: 'wave.motion3.json' }],
    } } }));
    await fs.writeFile(path.join(f.projectRoot, 'target.model3.json'), JSON.stringify({ Version: 3, FileReferences: { Motions: { wave: [{ File: 'wave.motion3.json' }] } } }));
    const settings = render(<PerformanceResourcesSettings />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    await screen.findByRole('option', { name: 'greet' });
    fireEvent.click(screen.getByRole('button', { name: /收录为动作包/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认收录' }));
    await waitFor(async () => expect((await f.packages.readState()).packages).toHaveLength(1));
    const id = (await f.packages.readState()).packages[0].id;
    await waitFor(() => expect(screen.getByRole('combobox', { name: '浏览来源' })).toHaveTextContent('动作包'));
    await waitFor(() => expect(screen.getByRole('button', { name: '选择多个动作' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '选择多个动作' }));
    fireEvent.click(screen.getByRole('button', { name: '全选当前列表' }));
    expect(within(screen.getByRole('listbox', { name: '动作与表情资源' })).getAllByRole('option', { selected: true })).toHaveLength(3);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'greet' } });
    fireEvent.click(screen.getByRole('button', { name: '取消选择当前列表' }));
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(within(screen.getByRole('listbox', { name: '动作与表情资源' })).getAllByRole('option', { selected: true })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '全选当前列表' }));
    fireEvent.click(screen.getByRole('button', { name: '取消选择当前列表' }));
    fireEvent.click(screen.getByRole('option', { name: 'greet' }));
    const list = screen.getByRole('listbox', { name: '动作与表情资源' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: ' ' });
    fireEvent.click(screen.getByRole('button', { name: '分配所选（2）…' }));
    const form = within(await screen.findByRole('form', { name: '分配动作角色' }));
    fireEvent.change(form.getByRole('combobox', { name: '角色名' }), { target: { value: 'Hero' } });
    fireEvent.click(form.getByRole('button', { name: '保存分配' }));
    await waitFor(async () => {
      const entries = (await f.packages.createReadSession()).manifests[0].performanceResources!.entries;
      expect(entries.filter(entry => entry.owner === 'Hero').map(entry => entry.sourceKey).sort()).toEqual(['cast/alice/greet', 'cast/alice/wave']);
      expect(entries.find(entry => entry.sourceKey === 'cast/bob/wave')?.owner).toBe('cast/bob');
    });
    await waitFor(() => expect(screen.queryByRole('form', { name: '分配动作角色' })).not.toBeInTheDocument());
    fireEvent.click((await screen.findByText('cast/bob/wave', { selector: 'code' })).closest('[role="option"]')!);
    fireEvent.click(screen.getByRole('button', { name: '分配角色…' }));
    const single = within(await screen.findByRole('form', { name: '分配动作角色' }));
    fireEvent.change(single.getByRole('combobox', { name: '角色名' }), { target: { value: 'Donor' } });
    fireEvent.click(single.getByRole('button', { name: '保存分配' }));
    await waitFor(async () => expect(await f.packages.resolve('target.model3.json', 'motion', `${id}@Donor:wave`)).toMatchObject({ sourceKey: 'cast/bob/wave' }));
    expect((await f.packages.readState()).modelOwners).toEqual({});
    await act(async () => { await f.packages.bindModelOwner('target.model3.json', 'Donor'); });
    settings.unmount();

    const change = vi.fn();
    const context = new PerformanceSceneContext(f.document);
    function Inspector() {
      const { targetModelPath, performanceCatalog } = useCharacterModelData(context, { kind: 'statement', statementId: 'perform' });
      return <Live2DResourceSelect character={f.document.meta.characters![0]} modelPath={targetModelPath} kind="motion" value="" onChange={change} performanceCatalog={performanceCatalog} />;
    }
    render(<Inspector />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: 'wave' }));
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(`${id}@Hero:wave`));
    expect(await f.packages.resolve('target.model3.json', 'motion', change.mock.calls[0][0])).toMatchObject({ external: true, sourceKey: 'cast/alice/wave' });
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: /^模型自带 / }));
    fireEvent.click(screen.getByRole('button', { name: 'wave' }));
    await waitFor(() => expect(change).toHaveBeenLastCalledWith('wave'));
    expect(await f.packages.resolve('target.model3.json', 'motion', 'wave')).toMatchObject({ external: false });
  });

  it('collects named model resources, edits the package, reorders and exports from one workspace', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: {
      Motions: { 'cast/alice/wave': [{ File: 'wave.motion3.json' }] },
      Expressions: [{ Name: 'cast/alice/smile', File: 'smile.exp3.json' }],
    } }));
    await fs.writeFile(path.join(f.projectRoot, 'smile.exp3.json'), expression);
    const dirty = vi.fn();
    render(<PerformanceResourcesSettings onDirtyChange={dirty} />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    fireEvent.click(screen.getByRole('button', { name: '收录此动作…' }));
    const extract = within(await screen.findByRole('form', { name: '收录到动作库' }));
    expect(extract.getByRole('button', { name: '确认收录' })).toBeDisabled();
    fireEvent.change(extract.getByRole('textbox', { name: '角色名' }), { target: { value: 'cast/alice' } });
    fireEvent.change(extract.getByRole('textbox', { name: '动作包名称' }), { target: { value: 'Shared' } });
    fireEvent.click(extract.getByRole('button', { name: '确认收录' }));
    await waitFor(async () => expect((await f.packages.readState()).packages).toHaveLength(1));
    const packageId = (await f.packages.readState()).packages[0].id;
    const collected = parseTemplatePackageManifest(JSON.parse(await fs.readFile(path.join(f.userRoot, 'templates', packageId, 'manifest.v2.json'), 'utf8')));
    expect(collected.performanceResources!.entries).toEqual([expect.objectContaining({ kind: 'motion', sourceKey: 'cast/alice/wave' })]);
    await waitFor(() => expect(f.templates.getPackages().some(item => item.manifest.template.id === packageId && item.source.scope === 'user')).toBe(true));
    await waitFor(() => expect(screen.getByRole('combobox', { name: '浏览来源' })).toHaveTextContent('动作包 · Shared'));
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    const description = screen.getByRole('textbox', { name: '资源说明' });
    fireEvent.change(description, { target: { value: '挥手致意' } });
    expect(dirty).not.toHaveBeenCalledWith(true);
    fireEvent.blur(description);
    await waitFor(async () => expect(await f.packages.resolve('target.model3.json', 'motion', `${packageId}@cast/alice:wave`)).toMatchObject({ description: '挥手致意' }));
    expect(dirty).not.toHaveBeenCalledWith(true);
    expect(await screen.findByTitle('动作预览模型')).toBeInTheDocument();

    const second = path.join(f.root, 'second');
    await f.packages.createFromModel({ model: f.source, destination: second, id: 'second', name: 'Second', version: '1.0.0' });
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [second] });
    fireEvent.click(screen.getByRole('button', { name: '管理动作包' }));
    fireEvent.click(screen.getByRole('button', { name: '从文件夹采用…' }));
    const management = within(screen.getByRole('region', { name: '项目动作包' }));
    await waitFor(() => expect(management.getAllByRole('button', { name: '上移' })).toHaveLength(2));
    await waitFor(() => expect(management.getAllByRole('button', { name: '上移' })[1]).toBeEnabled());
    fireEvent.click(management.getAllByRole('button', { name: '上移' })[1]);
    await waitFor(async () => expect((await f.packages.readState()).packages.map(item => item.id)).toEqual(['second', packageId]));
    await waitFor(() => expect(management.getAllByRole('group', { name: /^动作包 / })[1]).toHaveAccessibleName('动作包 Shared'));

    const zip = path.join(f.root, 'export.zip');
    f.save.mockResolvedValueOnce({ canceled: false, filePath: zip });
    fireEvent.click(management.getAllByRole('button', { name: '导出 ZIP' })[1]);
    await waitFor(async () => expect(await files.exists(zip)).toBe(true));
    const archive = await JSZip.loadAsync(await fs.readFile(zip));
    const exported = parseTemplatePackageManifest(JSON.parse(await archive.file('manifest.v2.json')!.async('string')));
    expect(exported.performanceResources!.entries[0]).toMatchObject({ name: 'wave', description: '挥手致意' });
    expect(archive.file(exported.performanceResources!.entries[0].files[0].file)).not.toBeNull();
    const exporting = vi.spyOn(f.packages, 'exportArchive');
    await waitFor(() => expect(management.getAllByRole('button', { name: '导出 ZIP' })[1]).toBeEnabled());
    fireEvent.click(management.getAllByRole('button', { name: '导出 ZIP' })[1]);
    await waitFor(() => expect(f.save).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(management.getAllByRole('button', { name: '导出 ZIP' })[1]).toBeEnabled());
    expect(exporting).not.toHaveBeenCalled();
  });

  it('discovers project models outside the scene and outfit conventions', async () => {
    const f = await fixture();
    const figure = path.join(f.projectRoot, DEFAULT_PROJECT_ASSET_ROOTS.figure);
    await fs.mkdir(figure, { recursive: true });
    await fs.copyFile(path.join(f.projectRoot, f.source), path.join(figure, 'unused.model3.json'));
    await fs.copyFile(path.join(f.projectRoot, 'wave.motion3.json'), path.join(figure, 'wave.motion3.json'));
    render(<PerformanceResourcesSettings />);
    fireEvent.click(screen.getByRole('combobox', { name: '浏览来源' }));
    fireEvent.click(await screen.findByRole('option', { name: '项目模型 · unused.model3.json' }));
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    fireEvent.change(screen.getByRole('textbox', { name: '资源说明' }), { target: { value: '未入场模型的动作' } });
    fireEvent.blur(screen.getByRole('textbox', { name: '资源说明' }));
    await waitFor(() => expect(f.annotations.listAnnotationTargets().flatMap(target => target.document.annotations)).toContainEqual(expect.objectContaining({ resource: { kind: 'modelEntry', model: `${DEFAULT_PROJECT_ASSET_ROOTS.figure}/unused.model3.json`, key: 'cast/alice/wave' }, description: '未入场模型的动作' })));
  });

  it('browses and annotates every package entry without requiring a scene model', async () => {
    const f = await fixture();
    const destination = path.join(f.root, 'package');
    const created = await f.packages.createFromModel({ model: f.source, destination, id: 'all', name: 'All', version: '1.0.0' });
    const manifest = structuredClone(created.manifest);
    const original = manifest.performanceResources!.entries[0];
    manifest.performanceResources = { schemaVersion: 1, entries: [original, { ...original, id: 'other-entry', owner: '另一个角色', description: '另一条说明' }] };
    await fs.writeFile(path.join(destination, 'manifest.v2.json'), JSON.stringify(manifest));
    await f.packages.adopt(destination);
    f.document.meta.characters = [];
    f.document.statements = [];
    const resolve = vi.spyOn(f.packages, 'resolve');
    render(<PerformanceResourcesSettings />);
    await waitFor(() => expect(screen.getAllByRole('option', { name: 'wave' })).toHaveLength(2));
    const list = screen.getByRole('listbox', { name: '动作与表情资源' });
    fireEvent.click(within(list).getAllByRole('option', { name: 'wave' })[1]);
    const description = screen.getByRole('textbox', { name: '资源说明' });
    fireEvent.change(description, { target: { value: '只修改这一个包内条目' } });
    fireEvent.blur(description);
    await waitFor(async () => {
      const session = await f.packages.createReadSession();
      const entries = session.manifests[0].performanceResources!.entries;
      expect(entries.find(item => item.id === 'other-entry')?.description).toBe('只修改这一个包内条目');
      expect(entries.find(item => item.id === original.id)?.description).toBeUndefined();
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('saves model explanations to project annotations and clears an override back to its template', async () => {
    const f = await fixture();
    await f.annotations.saveAnnotations({ draft: { ...f.annotations.createAnnotationDraft('user'), templateName: 'Acting', document: { schemaVersion: 1, id: 'acting', name: 'Acting', annotations: [
      { id: 'wave', kind: 'motion', resource: { kind: 'modelEntry', model: f.source, key: 'cast/alice/wave' }, description: 'Template wave' },
    ] } } });
    render(<PerformanceResourcesSettings />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    const description = screen.getByRole('textbox', { name: '资源说明' });
    expect(description).toHaveValue(''); expect(description).toHaveAttribute('placeholder', 'Template wave');
    fireEvent.change(description, { target: { value: 'Project wave' } }); fireEvent.blur(description);
    await waitFor(async () => expect((await f.query()).entries.find(item => item.identity.model === f.source)?.annotations[0]).toMatchObject({ description: 'Project wave', scope: 'project' }));
    fireEvent.change(description, { target: { value: '' } }); fireEvent.blur(description);
    await waitFor(async () => expect((await f.query()).entries.find(item => item.identity.model === f.source)?.annotations[0]).toMatchObject({ description: 'Template wave', scope: 'template' }));
    expect(description).toHaveAttribute('placeholder', 'Template wave');

  });

  it('adopts an installed package and collects a filtered model list to a custom directory with a role', async () => {
    const f = await fixture();
    const installed = path.join(f.userRoot, 'templates', 'installed');
    await f.packages.createFromModel({ model: f.source, destination: installed, id: 'installed', name: 'Installed', version: '1.0.0' });
    await f.templates.refresh();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: {
      Motions: { 'cast/alice/wave': [{ File: 'wave.motion3.json' }], 'cast/alice/greet': [{ File: 'wave.motion3.json' }], 'cast/bob/wave': [{ File: 'wave.motion3.json' }] },
      Expressions: [{ Name: 'cast/alice/waveSmile', File: 'smile.exp3.json' }, { Name: 'cast/alice/smile', File: 'smile.exp3.json' }, { Name: 'cast/bob/waveSmile', File: 'smile.exp3.json' }],
    } }));
    await fs.writeFile(path.join(f.projectRoot, 'smile.exp3.json'), expression);
    render(<PerformanceResourcesSettings />);
    fireEvent.click(screen.getByRole('button', { name: '管理动作包' }));
    fireEvent.click(screen.getByRole('button', { name: '采用 Installed' }));
    await waitFor(async () => expect((await f.packages.readState()).packages.map(item => item.id)).toEqual(['installed']));
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    await screen.findAllByRole('option', { name: 'wave' });
    chooseOption(screen.getByRole('combobox', { name: '角色分组' }), 'cast/alice');
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索名称或说明' }), { target: { value: 'wave' } });
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    fireEvent.click(screen.getByRole('button', { name: /收录为动作包/ }));
    fireEvent.change(screen.getByRole('textbox', { name: '角色名' }), { target: { value: '爱丽丝' } });
    fireEvent.change(screen.getByRole('textbox', { name: '动作包名称' }), { target: { value: 'Custom' } });
    fireEvent.click(screen.getByText('保存位置'));
    fireEvent.change(screen.getByRole('textbox', { name: '保存目录' }), { target: { value: f.root } });
    fireEvent.click(screen.getByRole('button', { name: '确认收录' }));
    await waitFor(async () => expect((await f.packages.readState()).packages).toHaveLength(2));
    const id = (await f.packages.readState()).packages[1].id;
    const manifestPath = path.join(f.root, id, 'manifest.v2.json');
    expect(await files.exists(manifestPath)).toBe(true);
    const manifest = parseTemplatePackageManifest(JSON.parse(await fs.readFile(manifestPath, 'utf8')));
    expect(manifest.performanceResources!.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'motion', owner: '爱丽丝', sourceKey: 'cast/alice/wave', name: 'wave' }),
      expect.objectContaining({ kind: 'expression', owner: '爱丽丝', sourceKey: 'cast/alice/waveSmile', name: 'waveSmile' }),
    ]));
    expect(manifest.performanceResources!.entries).toHaveLength(2);
    await f.packages.bindModelOwner('target.model3.json', '爱丽丝');
    expect(await f.packages.resolve('target.model3.json', 'motion', 'wave')).toMatchObject({ namespace: id, sourceKey: 'cast/alice/wave' });
    expect(await f.packages.resolve('target.model3.json', 'expression', 'waveSmile')).toMatchObject({ namespace: id, sourceKey: 'cast/alice/waveSmile' });
  });

  it('saves on selection, Enter and unmount, restores on Escape, and marks only failed saves dirty', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: { Motions: {
      'wave-1': [{ File: 'wave.motion3.json' }], 'wave-2': [{ File: 'wave.motion3.json' }], 'wave-3': [{ File: 'wave.motion3.json' }],
    } } }));
    const dirty = vi.fn();
    const view = render(<PerformanceResourcesSettings onDirtyChange={dirty} />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    fireEvent.click(await screen.findByRole('option', { name: 'wave-1' }));
    const description = screen.getByRole('textbox', { name: '资源说明' });
    fireEvent.change(description, { target: { value: 'First' } });
    fireEvent.click(screen.getByRole('option', { name: 'wave-2' }));
    await waitFor(() => expect(f.annotations.listAnnotationTargets().flatMap(target => target.document.annotations).some(item => item.description === 'First')).toBe(true));
    fireEvent.click(screen.getByRole('checkbox', { name: '只看未写说明' }));
    fireEvent.change(description, { target: { value: 'Second' } });
    fireEvent.keyDown(description, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('option', { name: 'wave-3' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByRole('option', { name: 'wave-1' })).not.toBeInTheDocument();
    fireEvent.change(description, { target: { value: 'Discarded' } });
    fireEvent.keyDown(description, { key: 'Escape' });
    expect(description).toHaveValue('');
    const save = vi.spyOn(f.annotations, 'saveAnnotations');
    save.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.change(description, { target: { value: 'Third' } }); fireEvent.blur(description);
    await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(true));
    fireEvent.click(screen.getByRole('button', { name: '重试保存' }));
    await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(false));
    fireEvent.change(description, { target: { value: 'Third on close' } });
    view.unmount();
    await waitFor(() => expect(f.annotations.listAnnotationTargets().flatMap(target => target.document.annotations).map(item => item.description)).toEqual(['First', 'Second', 'Third on close']));
  });

  it('navigates filtered resources, persists edits, and stays on a failed save', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: { Motions: {
      first: [{ File: 'wave.motion3.json' }], second: [{ File: 'wave.motion3.json' }],
    } } }));
    render(<PerformanceResourcesSettings />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    fireEvent.click(await screen.findByRole('option', { name: 'first' }));
    expect(screen.getByRole('button', { name: '上一项' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: '资源说明' }), { target: { value: 'Greeting' } });
    fireEvent.click(screen.getByRole('button', { name: '下一项' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'second' })).toHaveAttribute('aria-selected', 'true'));
    expect(f.annotations.listAnnotationTargets().flatMap(target => target.document.annotations).some(item => item.description === 'Greeting')).toBe(true);
    expect(screen.getByRole('button', { name: '下一项' })).toBeDisabled();
    vi.spyOn(f.annotations, 'saveAnnotations').mockRejectedValueOnce(new Error('disk full'));
    fireEvent.change(screen.getByRole('textbox', { name: '资源说明' }), { target: { value: 'Keep this draft' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '上一项' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '上一项' }));
    await screen.findByRole('button', { name: '重试保存' });
    expect(await screen.findByRole('option', { name: 'second' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('textbox', { name: '资源说明' })).toHaveValue('Keep this draft');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'no-match' } });
    expect(within(screen.getByRole('listbox', { name: '动作与表情资源' })).queryAllByRole('option')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(within(screen.getByRole('listbox', { name: '动作与表情资源' })).getAllByRole('option')).toHaveLength(2);
    expect(screen.getByRole('textbox', { name: '资源说明' })).toHaveValue('Keep this draft');
  });

  it('virtualizes over 7000 resources and follows keyboard selection in the same preview frame', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.projectRoot, f.source), JSON.stringify({ Version: 3, FileReferences: { Motions: Object.fromEntries(
      Array.from({ length: 7001 }, (_, index) => [`motion${index}`, [{ File: 'wave.motion3.json' }]]),
    ) } }));
    render(<PerformanceResourcesSettings />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    fireEvent.click(await screen.findByRole('option', { name: 'motion0' }));
    const frame = await screen.findByTitle('动作预览模型');
    const list = screen.getByRole('listbox', { name: '动作与表情资源' });
    expect(within(list).getAllByRole('option').length).toBeLessThan(100);
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getByRole('option', { name: 'motion1' })).toHaveAttribute('aria-selected', 'true'));
    await waitFor(() => expect(screen.getByTitle('动作预览模型')).toBe(frame));
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索名称或说明' }), { target: { value: 'motion7000' } });
    fireEvent.click(await screen.findByRole('option', { name: 'motion7000' }));
    expect(list.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: 'motion7000' }).id);
  });

  it('notifies resource issues once across refreshes and settings remounts while preserving failed upgrades', async () => {
    const f = await fixture();
    const packageRoot = path.join(f.root, 'shared');
    const made = await f.packages.createFromModel({ model: f.source, destination: packageRoot, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(packageRoot);
    const newer = structuredClone(made.manifest); newer.template.version = '2.0.0';
    const annotation = { schemaVersion: 1, id: 'notes', name: 'Notes', annotations: [
      { id: 'missing', kind: 'motion', resource: { kind: 'modelEntry', model: 'target.model3.json', key: 'lost' }, description: '保留的说明' },
      { id: 'wave', kind: 'motion', resource: { kind: 'modelEntry', model: f.source, key: 'cast/alice/wave' }, description: '挥手' },
    ] };
    const notePackage = (id: string, description: string) => createLoadedTemplatePackage({ manifestSchemaVersion: 2,
      template: { id, name: id, version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      performanceAnnotations: [{ ...annotation, annotations: annotation.annotations.map(item => item.id === 'wave' ? { ...item, description } : item) }],
    }, { scope: 'user', packageRoot: path.join(f.root, id) });
    f.templates.setPackages([
      { manifest: newer, source: { scope: 'user', packageRoot: path.join(f.root, 'broken-update') } },
      notePackage('notes-one', '挥手'), notePackage('notes-two', '告别'),
    ]);
    f.reports.push({ registered: true, resource: { runtimeKey: 'wave', kind: 'motion', runtimeFamily: 'cubism3-plus', asset: { source: 'wave.motion3.json', runtimeUri: 'asset://wave' } },
      compatibility: { status: 'partial', missingParameterIds: ['ParamMissing'], ignoredParameterIds: [], diagnostics: [] } });
    const notify = vi.spyOn(toast, 'showToast');
    const view = render(<PerformanceResourcesSettings active={false} />);
    await waitFor(() => expect(f.packages.getUpdateDiagnostics()).toHaveLength(1));
    const snapshot = await f.query();
    expect(snapshot.diagnostics.filter(issue => issue.code === 'annotation-conflict')).toHaveLength(1);
    expect(snapshot.unresolvedAnnotations).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    view.rerender(<PerformanceResourcesSettings />);
    await waitFor(() => expect(notify).toHaveBeenCalled());
    expect(notify.mock.calls.every(([, type]) => type === 'warning')).toBe(true);
    expect(screen.queryByRole('button', { name: /检查/ })).not.toBeInTheDocument();
    const notificationCount = notify.mock.calls.length;

    vi.spyOn(f.templates, 'refresh').mockResolvedValue();
    fireEvent.click(screen.getByRole('button', { name: '刷新资源' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新资源' })).toBeEnabled());
    expect(f.packages.getUpdateDiagnostics()).toEqual([expect.objectContaining({ code: 'update-failed', key: 'shared' })]);
    expect((await f.packages.readState()).packages[0].version).toBe('1.0.0');
    expect(notify).toHaveBeenCalledTimes(notificationCount);
    view.unmount();
    render(<PerformanceResourcesSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新资源' })).toBeEnabled());
    expect(notify).toHaveBeenCalledTimes(notificationCount);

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
    fireEvent.click(await screen.findByRole('button', { name: /切换角色/ }));
    fireEvent.click(screen.getByRole('button', { name: /^独立文件 / }));
    expect(screen.getByRole('button', { name: '预览 independent' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'independent' }));
    await act(async () => {});
    expect(change).toHaveBeenCalledTimes(1);
    expect(f.discover).toHaveBeenCalledWith(false);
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

  it('keeps file inspection out of browsing and can open another model for package playback', async () => {
    const f = await fixture();
    const reads = vi.spyOn(files, 'readFile');
    render(<PerformanceResourcesSettings />);
    chooseOption(screen.getByRole('combobox', { name: '浏览来源' }), '项目模型 · Donor');
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    await screen.findByTitle('动作预览模型');
    expect(reads.mock.calls.some(([file]) => file.endsWith('wave.motion3.json'))).toBe(false);
    fireEvent.click(screen.getByText('文件路径'));
    expect(reads.mock.calls.some(([file]) => file.endsWith('wave.motion3.json'))).toBe(false);
    const destination = path.join(f.root, 'shared');
    await f.packages.createFromModel({ model: f.source, destination, id: 'shared', name: 'Shared', version: '1.0.0' });
    await f.packages.adopt(destination);
    fireEvent.click(screen.getByRole('combobox', { name: '浏览来源' }));
    fireEvent.click(await screen.findByRole('option', { name: '动作包 · Shared' }));
    fireEvent.click(await screen.findByRole('option', { name: 'wave' }));
    const absolute = path.join(f.root, 'other.model3.json');
    await fs.copyFile(path.join(f.projectRoot, f.source), absolute);
    f.open.mockResolvedValueOnce({ canceled: false, filePaths: [absolute] });
    chooseOption(screen.getByRole('combobox', { name: '预览模型' }), '浏览其他模型文件…');
    await waitFor(() => expect(screen.getByRole('combobox', { name: '预览模型' })).toHaveTextContent('other.model3.json'));
    expect(await screen.findByRole('option', { name: 'wave' })).toBeInTheDocument();
  });
});
