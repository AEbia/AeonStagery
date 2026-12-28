/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { CollaborativeAssetManifest } from '../api/types/collaboration';
import { releaseCollaborationJoinHomeLockAfterRoomCreated } from '../App';
import {
  createAssetHandshakeState,
  createEmptyAssetHandshakeState,
} from '../services/collaboration/CollaborationAssetHandshake';
import { ProjectHome } from '../ui/onboarding/ProjectHome';

const collaborationManifest: CollaborativeAssetManifest = {
  'background/livehouse.png': {
    assetId: 'background-image:sha256:livehouse',
    kind: 'background-image',
    importKind: 'background',
    projectRelativePath: 'background/livehouse.png',
    entrypointPath: 'background/livehouse.png',
    contentHash: 'sha256:livehouse',
    createdAt: '2026-07-31T00:00:00.000Z',
    files: [{
      relativePath: 'background/livehouse.png',
      contentHash: 'sha256:livehouse-file',
      sizeBytes: 2048,
      mimeType: 'image/png',
    }],
  },
};

function makeTransferHandshake(status: 'uploading' | 'downloading') {
  return createAssetHandshakeState(
    collaborationManifest,
    status,
    status === 'uploading' ? 'local' : 'remote',
    {
      transfer: {
        currentFilePath: status === 'uploading' ? 'uploading/texture.png' : 'downloading/texture.png',
        currentFileBytes: 0,
        currentFileSizeBytes: 1024,
        completedFiles: 1,
        totalFiles: status === 'uploading' ? 2 : 4,
        completedBytes: 1024,
        totalBytes: status === 'uploading' ? 2048 : 4096,
      },
    },
  );
}

function renderHome(overrides: Partial<React.ComponentProps<typeof ProjectHome>> = {}) {
  const props: React.ComponentProps<typeof ProjectHome> = {
    defaultProjectName: 'Demo',
    defaultProjectLocation: 'D:/projects',
    collaborationEndpoint: '127.0.0.1:12345',
    collaborationDisplayName: '导演',
    collaborationStatus: 'disconnected',
    assetHandshake: createEmptyAssetHandshakeState(),
    collaborationServerStatus: null,
    shouldPromptExternalLibrary: false,
    externalLibraryPaths: [],
    recentProjects: [],
    onCreateProject: vi.fn(),
    onBrowseCreateLocation: vi.fn(async () => 'D:/chosen'),
    onRegisterWebGalAssetSource: vi.fn(async () => null),
    onBrowseCollaborationDirectory: vi.fn(async () => 'D:/join'),
    onOpenProject: vi.fn(),
    onImportTemplatePackage: vi.fn(),
    onOpenRecentProject: vi.fn(),
    onRenameRecentProject: vi.fn(),
    onRemoveRecentProject: vi.fn(),
    onHostNewCollaboration: vi.fn(),
    onHostExistingCollaboration: vi.fn(),
    onJoinCollaboration: vi.fn(),
    onStopCollaborationServer: vi.fn(),
    onStartTutorial: vi.fn(),
    onChooseExternalLibrary: vi.fn(),
    onReplaceExternalLibrary: vi.fn(),
    onRemoveExternalLibrary: vi.fn(),
    onSkipExternalLibrary: vi.fn(),
    ...overrides,
  };
  render(<ProjectHome {...props} />);
  return props;
}

function makeRecentProjects(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    name: `Project ${index + 1}`,
    projectFilePath: `D:/projects/project-${index + 1}/project.json`,
    rootPath: `D:/projects/project-${index + 1}`,
    lastOpenedAt: `2026-09-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
}

describe('ProjectHome collaboration entry', () => {
  it('opens the Live2D performance workbench from the command rail when callback is provided', () => {
    const onOpenPerformanceWorkbench = vi.fn();
    renderHome({ onOpenPerformanceWorkbench });
    fireEvent.click(screen.getByRole('button', { name: 'Live2D 动作' }));
    expect(onOpenPerformanceWorkbench).toHaveBeenCalledOnce();
  });

  it('validates and submits project resolution and fps during creation', async () => {
    const props = renderHome();
    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    fireEvent.change(screen.getByLabelText('宽度 (px)'), { target: { value: '1080' } });
    fireEvent.change(screen.getByLabelText('高度 (px)'), { target: { value: '1920' } });
    fireEvent.change(screen.getByLabelText('帧率 (fps)'), { target: { value: '0' } });
    expect((screen.getByRole('button', { name: '创建项目' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('1–240 fps');
    fireEvent.change(screen.getByLabelText('帧率 (fps)'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
    await waitFor(() => expect(props.onCreateProject).toHaveBeenCalledWith(expect.objectContaining({ videoFormat: { width: 1080, height: 1920, fps: 30 } })));
  });

  it('reveals recent projects from the button and right-click menu without opening them', async () => {
    const showItemInFolder = vi.fn().mockResolvedValue({ success: true });
    vi.stubGlobal('aeonStageryAPI', { fs: { showItemInFolder } });
    try {
      const projects = makeRecentProjects(1);
      const props = renderHome({ recentProjects: projects });
      fireEvent.click(within(screen.getByRole('region', { name: '最近项目' })).getByRole('button', { name: '在文件管理器中显示：Project 1' }));
      await waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith(projects[0].projectFilePath));
      fireEvent.contextMenu(screen.getByRole('button', { name: '打开最近项目：Project 1' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '在文件管理器中显示' }));
      await waitFor(() => expect(showItemInFolder).toHaveBeenCalledTimes(2));
      expect(props.onOpenRecentProject).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('requests renaming a recent project without opening or removing it', () => {
    const projects = makeRecentProjects(2);
    const props = renderHome({ recentProjects: projects });

    fireEvent.click(screen.getByRole('button', { name: '重命名项目：Project 2' }));

    expect(props.onRenameRecentProject).toHaveBeenCalledWith(projects[1]);
    expect(props.onOpenRecentProject).not.toHaveBeenCalled();
    expect(props.onRemoveRecentProject).not.toHaveBeenCalled();
  });

  it.each([0, 6])('keeps a history of %i projects compact without search or expansion controls', (count) => {
    renderHome({ recentProjects: makeRecentProjects(count) });
    const recents = within(screen.getByRole('region', { name: '最近项目' }));
    expect(recents.queryByRole('searchbox')).toBeNull();
    expect(recents.queryByRole('button', { name: /查看全部/ })).toBeNull();
    expect(recents.queryAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(count);
  });

  it('expands history without adding storyboard cards, restores expansion after search and confirms removal', () => {
    const onRemoveRecentProject = vi.fn();
    renderHome({
      recentProjects: makeRecentProjects(7),
      onRemoveRecentProject,
    });

    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(6);
    expect(screen.queryByText('Project 7')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看全部（7）' }));
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(7);
    expect(screen.getAllByRole('tab', { name: /选择项目：/ })).toHaveLength(6);
    expect(screen.queryByRole('tab', { name: '选择项目：Project 7' })).toBeNull();
    const input = screen.getByRole('searchbox', { name: '搜索历史项目' });
    input.focus();
    fireEvent.change(input, { target: { value: 'project-7' } });
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(7);
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(6);

    fireEvent.click(screen.getByRole('button', { name: '移除最近项目：Project 1' }));
    expect(onRemoveRecentProject).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain('Project 1');

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onRemoveRecentProject).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '移除最近项目：Project 1' }));
    fireEvent.click(screen.getByRole('button', { name: '移除' }));
    expect(onRemoveRecentProject).toHaveBeenCalledWith('D:/projects/project-1/project.json');
  });

  it('keeps the home locked after failed or cancelled setup and unlocks after room creation', () => {
    const setLocked = vi.fn();

    releaseCollaborationJoinHomeLockAfterRoomCreated(false, setLocked);
    expect(setLocked).not.toHaveBeenCalled();

    releaseCollaborationJoinHomeLockAfterRoomCreated(true, setLocked);
    expect(setLocked).toHaveBeenCalledOnce();
    expect(setLocked).toHaveBeenCalledWith(false);
  });

  it('renders tutorial, create, open, and collaboration as first-class start actions', () => {
    renderHome();

    expect(screen.getByRole('button', { name: /开始教程/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /新建项目/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /打开项目/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /导入模板包/ })).toBeTruthy();
    expect(screen.getByRole('region', { name: '素材来源' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '模板包' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /协作/ })).toBeTruthy();
  });

  it('imports a template package from the home action', async () => {
    const onImportTemplatePackage = vi.fn(async () => undefined);
    renderHome({ onImportTemplatePackage });

    fireEvent.click(screen.getByRole('button', { name: /导入模板包/ }));

    expect(onImportTemplatePackage).toHaveBeenCalledOnce();
  });

  it('offers template deletion from the home library manager without creating a project', async () => {
    const templatePackage = { id: 'webgal.subtitle', name: 'WebGAL Subtitle', version: '1.0.0', scope: 'user' as const, packageRoot: '/library/templates/subtitle' };
    const onDeleteTemplatePackage = vi.fn(async () => undefined);
    renderHome({ templatePackages: [templatePackage], onDeleteTemplatePackage });
    fireEvent.click(screen.getByRole('button', { name: '删除模板包 WebGAL Subtitle' }));
    await waitFor(() => expect(onDeleteTemplatePackage).toHaveBeenCalledWith(templatePackage));
  });

  it('keeps many libraries and templates reachable with their own actions and full text', async () => {
    const paths = Array.from({ length: 10 }, (_, index) => `D:/素材库/${'较长的目录名称/'.repeat(8)}library-${index}`);
    const packages = Array.from({ length: 12 }, (_, index) => ({
      id: `template.${'long-id.'.repeat(8)}${index}`,
      name: `${'较长的模板名称'.repeat(8)} ${index}`,
      version: '1.0.0',
      scope: 'user' as const,
    }));
    const props = renderHome({ externalLibraryPaths: paths, templatePackages: packages });
    const libraries = screen.getByRole('region', { name: '外部库列表' });
    const templates = screen.getByRole('region', { name: '模板包列表' });

    expect(screen.getByText('10 个外部库')).toBeTruthy();
    expect(screen.getByText('12 个模板包')).toBeTruthy();
    expect(libraries.tabIndex).toBe(0);
    expect(templates.tabIndex).toBe(0);
    expect(within(libraries).getByTitle(paths[9]).textContent).toBe(paths[9]);
    expect(within(templates).getByTitle(packages[11].name).textContent).toBe(packages[11].name);
    expect(within(templates).getByTitle(`${packages[11].id} · 1.0.0 · 用户`)).toBeTruthy();
    expect(libraries.contains(screen.getByRole('button', { name: /添加外部库/ }))).toBe(false);
    expect(templates.contains(screen.getByRole('button', { name: /导入模板包/ }))).toBe(false);

    fireEvent.click(within(libraries).getAllByRole('button', { name: '修改' })[9]);
    await waitFor(() => expect(props.onReplaceExternalLibrary).toHaveBeenCalledWith(9));
    fireEvent.click(within(libraries).getAllByRole('button', { name: '移除' })[8]);
    await waitFor(() => expect(props.onRemoveExternalLibrary).toHaveBeenCalledWith(8));
  });

  it('keeps template deletion failure feedback outside the scrollable list', async () => {
    const templatePackage = { id: 'template.demo', name: 'Demo', version: '1.0.0', scope: 'user' as const, packageRoot: '/library/demo' };
    const onDeleteTemplatePackage = vi.fn(async () => { throw new Error('目录被占用'); });
    renderHome({ templatePackages: [templatePackage], onDeleteTemplatePackage });

    fireEvent.click(screen.getByRole('button', { name: '删除模板包 Demo' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('目录被占用'));

    const list = screen.getByRole('region', { name: '模板包列表' });
    expect(list.contains(screen.getByRole('alert'))).toBe(false);
    expect(within(list).getByTitle('Demo')).toBeTruthy();
    expect((screen.getByRole('button', { name: '删除模板包 Demo' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('submits template order changes from the compact create list', async () => {
    const props = renderHome({
      templatePackages: [
        { id: 'template.alpha', name: 'Alpha', version: '1.0.0', scope: 'user' },
        { id: 'template.beta', name: 'Beta', version: '1.0.0', scope: 'user' },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    const templates = screen.getByRole('region', { name: '项目模板列表' });
    fireEvent.click(within(templates).getByRole('button', { name: 'Beta 上移' }));
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));

    await waitFor(() => expect(props.onCreateProject).toHaveBeenCalledWith(expect.objectContaining({
      templates: expect.objectContaining({ enabledTemplateIds: ['template.beta', 'template.alpha'] }),
    })));
  });

  it('enables every available template by default and submits deliberate selection changes', async () => {
    const onCreateProject = vi.fn(async () => undefined);
    renderHome({
      templatePackages: [
        { id: 'template.alpha', name: 'Alpha', version: '1.0.0', scope: 'project' },
        { id: 'template.beta', name: 'Beta', version: '1.0.0', scope: 'user' },
      ],
      onCreateProject,
    });

    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    const alpha = screen.getByRole('checkbox', { name: '启用模板 Alpha' }) as HTMLInputElement;
    const beta = screen.getByRole('checkbox', { name: '启用模板 Beta' }) as HTMLInputElement;
    expect(alpha.checked).toBe(true);
    expect(beta.checked).toBe(true);

    fireEvent.click(alpha);
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));

    await waitFor(() => expect(onCreateProject).toHaveBeenCalledOnce());
    expect(onCreateProject).toHaveBeenCalledWith(expect.objectContaining({
      templates: expect.objectContaining({ enabledTemplateIds: ['template.beta'] }),
    }));
  });

  it('creates a project with no enabled templates after unchecking the last package', async () => {
    const onCreateProject = vi.fn(async () => undefined);
    renderHome({ templatePackages: [{ id: 'template.alpha', name: 'Alpha', version: '1.0.0', scope: 'user' }], onCreateProject });
    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    const checkbox = screen.getByRole('checkbox', { name: '启用模板 Alpha' }) as HTMLInputElement;
    expect(checkbox.disabled).toBe(false);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
    await waitFor(() => expect(onCreateProject).toHaveBeenCalledWith(expect.objectContaining({ templates: expect.objectContaining({ enabledTemplateIds: [] }) })));
  });

  it('starts the first lesson from the primary home action', () => {
    const onStartTutorial = vi.fn();
    renderHome({ onStartTutorial });

    fireEvent.click(screen.getByRole('button', { name: /开始教程/ }));

    expect(onStartTutorial).toHaveBeenCalledOnce();
  });

  it('switches between collaboration host and join flows', () => {
    renderHome();

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    expect(screen.getByRole('button', { name: /主持新剧本/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /主持已有剧本/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /加入房间/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /加入房间/ }));
    expect(screen.getByRole('heading', { level: 1, name: '加入房间' })).toBe(document.activeElement);
    expect(screen.getByText('服务器')).toBeTruthy();
    expect(screen.getByText('本地协作工作区')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    fireEvent.click(screen.getByRole('button', { name: /主持新剧本/ }));
    expect(screen.getByRole('heading', { level: 1, name: '主持新剧本' })).toBe(document.activeElement);
    expect(screen.getByText('项目名称')).toBeTruthy();
    expect(screen.getByText('端口')).toBeTruthy();
  });

  it.each([
    { status: 'connecting' as const, label: '连接中', endpoint: '192.168.1.8:12345' },
    { status: 'seeding' as const, label: '准备协作', endpoint: '10.0.0.5:12345' },
  ])('shows the collaboration phase and server address on the home surface', ({ status, label, endpoint }) => {
    renderHome({ collaborationStatus: status, collaborationEndpoint: endpoint });

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));

    const progress = screen.getByRole('status');
    expect(progress.textContent).toContain(label);
    expect(progress.textContent).toContain('服务器地址');
    expect(progress.textContent).toContain(endpoint);
  });

  it('renders shared upload progress and forwards the cancel action', () => {
    const onCancelResourceTransfer = vi.fn();
    renderHome({
      assetHandshake: makeTransferHandshake('uploading'),
      onCancelResourceTransfer,
    });

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));

    const panel = screen.getByTestId('collaboration-asset-handshake');
    expect(panel.textContent).toContain('uploading/texture.png');
    expect(panel.textContent).toContain('上传');
    expect(panel.textContent).toContain('50%');
    expect(panel.textContent).toContain('1.0 KB / 2.0 KB');
    expect(panel.textContent).toContain('1/2 文件');

    fireEvent.click(screen.getByRole('button', { name: '取消传输' }));
    expect(onCancelResourceTransfer).toHaveBeenCalledOnce();
  });

  it('renders shared download progress with path, percentage, and byte totals', () => {
    renderHome({ assetHandshake: makeTransferHandshake('downloading') });

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));

    const panel = screen.getByTestId('collaboration-asset-handshake');
    expect(panel.textContent).toContain('downloading/texture.png');
    expect(panel.textContent).toContain('下载');
    expect(panel.textContent).toContain('25%');
    expect(panel.textContent).toContain('1.0 KB / 4.0 KB');
    expect(panel.textContent).toContain('1/4 文件');
  });

  it('submits join flow with endpoint, display name, and selected local directory', () => {
    const onJoinCollaboration = vi.fn();
    renderHome({ onJoinCollaboration });

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    fireEvent.click(screen.getByRole('button', { name: /加入房间/ }));
    fireEvent.change(screen.getByPlaceholderText('127.0.0.1:12345'), {
      target: { value: '192.168.1.8:12345' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^加入房间$/ }));

    expect(onJoinCollaboration).toHaveBeenCalledWith({
      endpoint: '192.168.1.8:12345',
      displayName: '导演',
      rootPath: 'D:/projects/AeonStagery Collaboration Session',
    });
  });

  it('provides a clean collaboration view without warning clutter, with password visibility toggle', () => {
    renderHome();

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    expect(screen.queryByText(/资源同步会先确认，再写入/)).toBeNull();
    expect(screen.queryByText(/同步计划会先展示/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /加入房间/ }));
    expect(screen.queryByText(/加入前会校验服务器资源/)).toBeNull();
    expect(screen.queryByText(/确认后，服务器剧本会覆写本地项目的主剧本 JSON/)).toBeNull();

    const pwdInput = screen.getByPlaceholderText('输入主持人提供的密码') as HTMLInputElement;
    expect(pwdInput.type).toBe('password');
    const eyeToggle = screen.getByRole('button', { name: '显示密码' });
    fireEvent.click(eyeToggle);
    expect(pwdInput.type).toBe('text');
    expect(screen.getByRole('button', { name: '隐藏密码' })).toBeTruthy();
  });

  it('reads a selected WebGAL script and shows a conversion preview', async () => {
    const originalApi = (window as any).aeonStageryAPI;
    (window as any).aeonStageryAPI = {
      dialog: {
        showOpen: vi.fn(async () => ({ canceled: false, filePaths: ['D:/scripts/1.txt'] })),
      },
      fs: {
        readTextFile: vi.fn(async () => ({ success: true, data: 'changeBg:A.png;\n:你好;' })),
      },
    };
    try {
      renderHome();
      fireEvent.click(screen.getByRole('button', { name: /新建项目/ }));
      fireEvent.click(screen.getByRole('button', { name: /选择剧本文件/ }));
      expect(await screen.findByText(/对白 1 句/)).toBeTruthy();
      expect(screen.getByText(/背景 1 处/)).toBeTruthy();
      expect(screen.getByText(/1\.txt/)).toBeTruthy();
    } finally {
      (window as any).aeonStageryAPI = originalApi;
    }
  });

  it('shows an error when the selected WebGAL script cannot be read', async () => {
    const originalApi = (window as any).aeonStageryAPI;
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    (window as any).aeonStageryAPI = {
      dialog: {
        showOpen: vi.fn(async () => ({ canceled: false, filePaths: ['D:/scripts/missing.txt'] })),
      },
      fs: {
        readTextFile: vi.fn(async () => ({ success: false, error: 'ENOENT' })),
      },
    };
    try {
      renderHome();
      fireEvent.click(screen.getByRole('button', { name: /新建项目/ }));
      fireEvent.click(screen.getByRole('button', { name: /选择剧本文件/ }));
      await screen.findByRole('button', { name: /选择剧本文件/ });
      expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining('读取 WebGAL 剧本失败'));
    } finally {
      alertSpy.mockRestore();
      (window as any).aeonStageryAPI = originalApi;
    }
  });

  it('navigates seamlessly through create subviews and returns via breadcrumbs and back buttons', () => {
    renderHome();

    // Start -> Create form
    fireEvent.click(screen.getByRole('button', { name: /新建项目/ }));
    expect(screen.getByPlaceholderText('例如：第 1 话演出稿')).toBeTruthy();
    expect(screen.getByRole('button', { name: '开始制作' })).toBeTruthy();

    // Create form -> Template capabilities
    fireEvent.click(screen.getByRole('button', { name: /配置模板能力/ }));
    expect(screen.getByText('服装模型导入方式')).toBeTruthy();
    expect(screen.getByText('默认对白样式')).toBeTruthy();
    expect(screen.queryByText('默认镜头')).toBeNull();
    expect(screen.queryByText('默认光照')).toBeNull();
    expect(within(screen.getByRole('navigation', { name: '页面导航' })).getByRole('button', { name: '新建项目' })).toBeTruthy();

    // Template capabilities -> Create form via breadcrumb
    fireEvent.click(within(screen.getByRole('navigation', { name: '页面导航' })).getByRole('button', { name: '新建项目' }));
    expect(screen.getByPlaceholderText('例如：第 1 话演出稿')).toBeTruthy();

    // Create form -> Start via breadcrumb
    fireEvent.click(screen.getByRole('button', { name: '开始制作' }));
    expect(screen.getByRole('button', { name: /开始教程/ })).toBeTruthy();
  });

  it('keeps cast and import choices when completing template configuration and creating the project', async () => {
    const props = renderHome({ templatePackages: [{
      id: 'template.cast', name: 'Cast', version: '1.0.0', scope: 'user',
      characterPresets: [{ id: 'hero', name: 'Hero', variantCount: 2 }],
    }] });
    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    fireEvent.change(screen.getByPlaceholderText('例如：第 1 话演出稿'), { target: { value: 'Opening scene' } });
    fireEvent.click(screen.getByRole('button', { name: '配置模板能力' }));
    fireEvent.click(screen.getByText('Hero'));
    fireEvent.click(screen.getByRole('combobox', { name: '服装模型导入方式' }));
    fireEvent.click(screen.getByRole('option', { name: '完整导入（全部服装）' }));
    fireEvent.click(screen.getByRole('button', { name: '完成配置' }));
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));

    await waitFor(() => expect(props.onCreateProject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'Opening scene',
      templates: expect.objectContaining({
        enabledTemplateIds: ['template.cast'], selectedCharacterPresetIds: ['hero'], characterVariantImportMode: 'all',
      }),
    })));
  });

  it('supports direct ancestor navigation via breadcrumbs in collaboration mode', () => {
    renderHome();

    // Start -> Collab
    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    expect(screen.getByRole('button', { name: /主持新剧本/ })).toBeTruthy();

    // Collab -> Host New
    fireEvent.click(screen.getByRole('button', { name: /主持新剧本/ }));
    expect(screen.getByPlaceholderText('例如：第 1 话协作')).toBeTruthy();

    // Click '开始制作' breadcrumb to return directly to root start view
    fireEvent.click(screen.getByRole('button', { name: '开始制作' }));
    expect(screen.getByRole('button', { name: /新建项目/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /开始教程/ })).toBeTruthy();
  });
  it('defaults hosting to network access and forwards a local-only/password choice', async () => {
    const onHostExistingCollaboration = vi.fn(async () => undefined);
    renderHome({ onHostExistingCollaboration });
    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    fireEvent.click(screen.getByRole('button', { name: /主持已有剧本/ }));
    const network = screen.getByRole('checkbox', { name: /允许其他设备连接/ }) as HTMLInputElement;
    expect(network.checked).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('留空自动生成随机密码'), { target: { value: 'my room password' } });
    fireEvent.click(network);
    fireEvent.click(screen.getByRole('button', { name: /选择项目并主持/ }));
    await waitFor(() => expect(onHostExistingCollaboration).toHaveBeenCalledWith({
      displayName: '导演', port: 12345, allowNetwork: false, password: 'my room password',
    }));
  });

  it('forwards a manual connection password without adding it to the address', () => {
    const onJoinCollaboration = vi.fn(async () => undefined);
    renderHome({ onJoinCollaboration });
    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    fireEvent.click(screen.getByRole('button', { name: /加入房间/ }));
    fireEvent.change(screen.getByPlaceholderText('输入主持人提供的密码'), { target: { value: 'my room password' } });
    fireEvent.click(screen.getByRole('button', { name: /^加入房间$/ }));
    expect(onJoinCollaboration).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: '127.0.0.1:12345', password: 'my room password',
    }));
  });

  it('switches directly between collaboration modes using segmented tabs without menu bounce', () => {
    renderHome();

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));
    fireEvent.click(screen.getByRole('button', { name: /加入房间/ }));
    expect(screen.getByText('服务器')).toBeTruthy();

    // Directly switch to host existing via tab
    fireEvent.click(screen.getByRole('tab', { name: '切换到主持已有剧本' }));
    expect(screen.getByRole('button', { name: /选择项目并主持/ })).toBeTruthy();

    // Directly switch to host new via tab
    fireEvent.click(screen.getByRole('tab', { name: '切换到主持新剧本' }));
    expect(screen.getByPlaceholderText('例如：第 1 话协作')).toBeTruthy();
    expect(screen.getByRole('button', { name: /创建并主持/ })).toBeTruthy();
  });

  it('renders server credentials without a standalone token item', () => {
    const onStopCollaborationServer = vi.fn();
    renderHome({
      collaborationServerStatus: {
        running: true,
        host: '127.0.0.1',
        port: 12345,
        dataDir: 'D:/data',
        localUrl: 'http://127.0.0.1:12345',
        lanUrls: ['http://192.168.1.10:12345'],
        connectionPassword: 'secret-password',
        accessToken: 'secret-access-token-12345',
        inviteUrls: ['http://192.168.1.10:12345/#token=secret-access-token-12345'],
        assetRoot: 'D:/data/assets',
        hasState: true,
      },
      onStopCollaborationServer,
    });

    fireEvent.click(screen.getByRole('button', { name: /协作/ }));

    // Status header is rendered
    expect(screen.getByText(/本机服务器 运行中/)).toBeTruthy();
    expect(screen.getByText('http://127.0.0.1:12345')).toBeTruthy();
    expect(screen.getByRole('button', { name: '停止服务器' })).toBeTruthy();

    // Invite URL item
    expect(screen.getByDisplayValue('http://192.168.1.10:12345/#token=secret-access-token-12345')).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制链接' })).toBeTruthy();

    // Password item with eye toggle
    const pwdInput = screen.getByLabelText('协作连接密码') as HTMLInputElement;
    expect(pwdInput.value).toBe('secret-password');
    expect(pwdInput.type).toBe('password');
    const pwdEye = screen.getAllByRole('button', { name: '显示密码' })[0];
    fireEvent.click(pwdEye);
    expect(pwdInput.type).toBe('text');
    expect(screen.getByRole('button', { name: '复制密码' })).toBeTruthy();

    expect(screen.queryByLabelText('协作访问 Token')).toBeNull();
    expect(screen.queryByRole('button', { name: '复制 Token' })).toBeNull();

    // Details initially hidden
    expect(screen.queryByText('资源目录')).toBeNull();

    // Toggle details
    fireEvent.click(screen.getByRole('button', { name: '连接详情' }));
    expect(screen.getByText('资源目录')).toBeTruthy();
    expect(screen.getByText('http://192.168.1.10:12345')).toBeTruthy();

    // Stop server action
    fireEvent.click(screen.getByRole('button', { name: '停止服务器' }));
    expect(onStopCollaborationServer).toHaveBeenCalledOnce();
  });

});


describe('ProjectHome stage entrance', () => {
  it('focuses the continue action and opens the latest project from the stage and body Enter', async () => {
    const projects = makeRecentProjects(2);
    const props = renderHome({ recentProjects: projects });
    const stage = screen.getByRole('region', { name: 'Project 1' });
    const resume = within(stage).getByRole('button', { name: '继续制作：Project 1' });
    expect(document.activeElement).toBe(resume);
    fireEvent.click(resume);
    await waitFor(() => expect(props.onOpenRecentProject).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(resume.hasAttribute('disabled')).toBe(false));
    resume.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => expect(props.onOpenRecentProject).toHaveBeenCalledTimes(2));
    expect(props.onOpenRecentProject).toHaveBeenLastCalledWith(projects[0].projectFilePath);
  });

  it('ignores body Enter while removal is modal, and ignores composed or modified keys', () => {
    const props = renderHome({ recentProjects: makeRecentProjects(2) });
    (document.activeElement as HTMLElement).blur();
    for (const key of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { isComposing: true }]) {
      fireEvent.keyDown(window, { key: 'Enter', ...key });
    }
    fireEvent.click(screen.getByRole('button', { name: '移除最近项目：Project 2' }));
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(props.onOpenRecentProject).not.toHaveBeenCalled();
  });

  it('searches the full history without opening on input Enter and restores the collapsed list on clear', async () => {
    const props = renderHome({ recentProjects: makeRecentProjects(9) });
    const selectedCard = screen.getByRole('tab', { name: '选择项目：Project 2' });
    fireEvent.click(selectedCard);
    const input = screen.getByRole('searchbox', { name: '搜索历史项目' });
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onOpenRecentProject).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'PROJECT project-9' } });
    expect(screen.queryByRole('button', { name: '打开最近项目：Project 1' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开最近项目：Project 9' })).toBeTruthy();
    expect(screen.getByLabelText('匹配 1 项，共 9 项').textContent).toBe('1 / 9');
    expect(selectedCard.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(props.onOpenRecentProject).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onOpenRecentProject).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    fireEvent.click(screen.getByRole('button', { name: '打开最近项目：Project 9' }));
    await waitFor(() => expect(props.onOpenRecentProject).toHaveBeenCalledExactlyOnceWith('D:/projects/project-9/project.json'));
    await waitFor(() => expect(screen.getByRole('button', { name: '打开最近项目：Project 9' }).hasAttribute('disabled')).toBe(false));
    expect(selectedCard.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(6);
    fireEvent.change(input, { target: { value: 'PROJECT' } });
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(9);
    fireEvent.change(input, { target: { value: 'missing' } });
    expect(screen.getByRole('status').textContent).toContain('没有匹配“missing”的项目');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onOpenRecentProject).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getAllByRole('button', { name: /打开最近项目：/ })).toHaveLength(6);
  });

  it('keeps the create draft, shared canvas settings and source targets across command navigation', () => {
    renderHome({ externalLibraryPaths: ['D:/game'] });
    const commands = screen.getByRole('navigation', { name: '主命令' });
    fireEvent.click(within(commands).getByRole('button', { name: '新建项目' }));
    expect(within(commands).getByRole('button', { name: '新建项目' }).getAttribute('aria-current')).toBe('page');
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: 'My scene' } });
    fireEvent.change(screen.getByLabelText('项目位置'), { target: { value: 'D:/custom' } });
    fireEvent.change(screen.getByLabelText('宽度 (px)'), { target: { value: '1080' } });
    fireEvent.click(within(commands).getByRole('button', { name: '协作' }));
    expect(within(commands).getByRole('button', { name: '协作' }).getAttribute('aria-current')).toBe('page');
    expect(within(commands).getByRole('button', { name: '新建项目' }).hasAttribute('aria-current')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /主持新剧本/ }));
    expect((screen.getByLabelText('宽度 (px)') as HTMLInputElement).value).toBe('1080');
    fireEvent.change(screen.getByLabelText('昵称'), { target: { value: 'Alice' } });
    fireEvent.click(within(commands).getByRole('button', { name: '新建项目' }));
    expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('My scene');
    expect((screen.getByLabelText('项目位置') as HTMLInputElement).value).toBe('D:/custom');
    fireEvent.click(screen.getByRole('button', { name: '配置模板能力' }));
    expect(within(commands).getByRole('button', { name: '新建项目' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(commands).getByRole('button', { name: '协作' }));
    fireEvent.click(screen.getByRole('button', { name: /主持新剧本/ }));
    expect((screen.getByLabelText('昵称') as HTMLInputElement).value).toBe('Alice');
    const sources = screen.getByRole('region', { name: '素材来源' });
    expect(sources.querySelector('[data-tutorial-target="external-library-add"]')).toBeTruthy();
    expect(sources.querySelector('[data-tutorial-target="external-library-replace-0"]')).toBeTruthy();
  });

  it('prevents duplicate opening while a project is pending', async () => {
    let finish: () => void = () => {};
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const props = renderHome({ recentProjects: makeRecentProjects(2), onOpenRecentProject: vi.fn(() => pending) });
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(props.onOpenRecentProject).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: '继续制作：Project 1' }).hasAttribute('disabled')).toBe(false));
  });

  it('blocks navigation and other project opens until the pending open finishes', async () => {
    let finish = () => {};
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const props = renderHome({ recentProjects: makeRecentProjects(2), onOpenRecentProject: vi.fn(() => pending) });
    fireEvent.click(screen.getByRole('button', { name: '继续制作：Project 1' }));
    expect(screen.getByRole('button', { name: /^新建项目$/ }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'AeonStagery 首页' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    expect(screen.queryByLabelText('项目名称')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'AeonStagery 首页' }));
    fireEvent.click(screen.getByRole('button', { name: '打开最近项目：Project 2' }));
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(props.onOpenRecentProject).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '继续制作：Project 1' }).hasAttribute('disabled')).toBe(true);
    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: '打开最近项目：Project 2' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /^新建项目$/ }));
    expect(screen.getByLabelText('项目名称')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'AeonStagery 首页' }));
    fireEvent.click(screen.getByRole('button', { name: '打开最近项目：Project 2' }));
    await waitFor(() => expect(props.onOpenRecentProject).toHaveBeenLastCalledWith('D:/projects/project-2/project.json'));
  });

  it('offers empty-stage actions without trying to open a missing project', () => {
    const props = renderHome();
    expect(screen.getByRole('heading', { name: '舞台已就绪' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(props.onOpenRecentProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '跟随教程制作第一幕' }));
    expect(props.onStartTutorial).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '创建第一个项目' }));
    expect(screen.getByLabelText('项目名称')).toBeTruthy();
  });
});
