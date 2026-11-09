/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InlineFilePicker } from '../ui/InlineFilePicker';
import { CompanionPerformancePickers } from '../ui/timeline/inspector/panels/CompanionPerformancePickers';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument, type DialogueCompanion, type SceneStatement } from '../api/types/semantic-scene';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import type { TimelineScene } from '../ui/timeline/semanticTimelineTypes';
import { TemplatePackageCatalog } from '../services/template-package/TemplatePackageCatalog';
import { parseTemplatePackageManifest, type LoadedTemplatePackage } from '../services/template-package/TemplatePackageManifest';
import { SemanticTimelineAuthoringService } from '../services/timeline-authoring/SemanticTimelineAuthoringService';
import { AUTHORING_SCHEMA_VERSION } from '../api/types/authoring';
import { sceneDocumentCodec } from '../services/semantic-scene';

const state = vi.hoisted(() => ({
  adapter: {
    readModel: vi.fn(),
    playMotion: vi.fn(),
    stopAllMotions: vi.fn(),
    setExpression: vi.fn(),
  },
  assets: { importAssetPath: vi.fn(async () => 'background/imported.png') },
}));


const catalogServices = {
  templatePackages: new TemplatePackageCatalog(),
  projectResources: { getCurrentProject: () => ({}), resolveForRead: async (reference: string) => reference },
  fileAccess: { readFile: async (path: string) => {
    const data: { motions: string[]; expressions: string[] } = await state.adapter.readModel(path);
    return { path, data: JSON.stringify({ FileReferences: {
      Motions: Object.fromEntries(data.motions.map(key => [key, []])),
      Expressions: data.expressions.map(Name => ({ Name })),
    } }) };
  } },
};

vi.mock('../ui/context/AppContext', () => ({
  useCharacterAdapter: () => state.adapter,
  useSceneAssetService: () => state.assets,
  useOptionalApp: () => ({ services: catalogServices }),
}));
vi.mock('../ui/AssetBrowserModal', () => ({
  AssetBrowserModal: ({ onSelect, onClose }: { onSelect: (path: string) => void; onClose: () => void }) => (
    <div role="dialog" aria-label="资源浏览器">
      <button onClick={() => { onSelect('background/library.png'); onClose(); }}>使用选中资源</button>
    </div>
  ),
}));

const sceneData: TimelineScene = {
  sceneId: 'scene',
  meta: { title: 'Scene', characters: [
    { id: 'hero', name: '主角', model: 'figure/hero/default.model.json' },
    { id: 'side', name: '配角', model: 'figure/side/model.json' },
  ] },
  timeline: [],
};
const companion: Extract<DialogueCompanion, { type: 'characterPerformance' }> = {
  id: 'performance', type: 'characterPerformance', anchor: 'start', offset: 0,
  params: { target: '$speaker' },
};

function companionDocument(time = 0, entrances: SceneStatement[] = []): CurrentSceneDocument {
  return {
    schemaVersion: SCENE_SCHEMA_VERSION, sceneId: sceneData.sceneId, meta: structuredClone(sceneData.meta),
    statements: [...entrances, { id: 'line', time, type: 'dialogue',
      params: { speakerId: 'hero', text: 'Hello', durationSeconds: 2 }, companions: [structuredClone(companion)] }],
  };
}

function pickerProps(document: CurrentSceneDocument) {
  const parent = document.statements.find((item) => item.type === 'dialogue');
  const performance = parent?.companions?.find((item) => item.type === 'characterPerformance');
  if (!parent || !performance) throw new Error('Missing companion fixture');
  return {
    companion: performance, parentStatementId: parent.id, context: new PerformanceSceneContext(document),
    sceneData: { sceneId: document.sceneId, meta: document.meta, timeline: [] }, onChange: vi.fn(),
  };
}

describe('Inspector resource controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    catalogServices.templatePackages.setPackages([]);
    state.adapter.readModel.mockReset();
    state.adapter.readModel.mockResolvedValue({ motions: ['mygo/hero/nod'], expressions: ['smile'] });
  });
  afterEach(cleanup);

  function profilePackage(description: string): LoadedTemplatePackage {
    return { source: { scope: 'user', packageRoot: '/templates/acting' }, manifest: parseTemplatePackageManifest({
      manifestSchemaVersion: 2,
      template: { id: 'acting', name: 'Acting', version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
      performanceProfiles: [{ schemaVersion: 1, id: 'acting-profile', name: 'Acting', characters: [{
        id: 'hero', motions: [{ key: 'mygo/hero/nod', description }], expressions: [{ key: 'smile', description: '微笑' }],
      }] }],
    }) };
  }

  it('binds descriptions to the default model across outfit changes, template edits and disablement', async () => {
    catalogServices.templatePackages.setPackages([profilePackage('默认模型点头')]);
    const document = companionDocument(5, [{ id: 'change', type: 'characterPresence', time: 3,
      params: { mode: 'enter', id: 'hero', model: 'figure/hero/outfit.model.json' } }]);
    const view = render(<CompanionPerformancePickers {...pickerProps(document)} />);
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    await screen.findByRole('button', { name: 'nod' });
    expect(screen.queryByText(/默认模型点头/)).toBeNull();
    expect(screen.getByRole('button', { name: 'nod' }).getAttribute('title')).toBe('mygo/hero/nod');

    document.meta.characters![0].model = 'figure/hero/outfit.model.json';
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} />);
    await screen.findByText(/默认模型点头/);
    act(() => { catalogServices.templatePackages.setPackages([profilePackage('修改后的点头说明')]); });
    await screen.findByText(/修改后的点头说明/);
    expect(screen.queryByText(/默认模型点头/)).toBeNull();
    act(() => { catalogServices.templatePackages.setPackages([]); });
    await waitFor(() => expect(screen.queryByText(/修改后的点头说明/)).toBeNull());
    expect(await screen.findByRole('button', { name: 'nod' })).toBeTruthy();
  });

  it('retries a failed read, blocks a selection after file failure, and saves resolved resource values through semantic authoring', async () => {
    state.adapter.readModel.mockRejectedValue(new Error('Disk unavailable'));
    let document = companionDocument();
    const authoring = new SemanticTimelineAuthoringService();
    const onChange = vi.fn((key: string, value: unknown) => {
      const companion = document.statements[0].companions![0];
      if (companion.type !== 'characterPerformance') throw new Error('Expected performance');
      document = authoring.author(document, {
        version: AUTHORING_SCHEMA_VERSION, correlationId: 'catalog-pick', origin: 'timeline-editor', kind: 'update-dialogue-companion',
        locator: { statementId: 'line', companionId: companion.id },
        patch: { params: { ...companion.params, [key]: value } },
      }).document;
    });
    render(<CompanionPerformancePickers {...pickerProps(document)} onChange={onChange} />);
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    await screen.findByText('模型读取失败。请在 Live2D动作资源页检查文件路径。');
    expect(screen.queryByRole('button', { name: 'nod' })).toBeNull();
    state.adapter.readModel.mockResolvedValue({ motions: ['mygo/hero/nod'], expressions: ['smile'] });
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    const option = await screen.findByRole('button', { name: 'nod' });
    state.adapter.readModel.mockRejectedValueOnce(new Error('File disappeared'));
    fireEvent.click(option);
    await screen.findByRole('alert');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    fireEvent.click(await screen.findByRole('button', { name: 'nod' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('combobox', { name: '表情' }));
    fireEvent.click(await screen.findByRole('button', { name: 'smile' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    const saved = sceneDocumentCodec.prepareForSave(document);
    const loaded = sceneDocumentCodec.parseAndValidate(JSON.parse(JSON.stringify(saved)));
    expect(loaded.statements[0].companions![0].params).toMatchObject({
      target: '$speaker', motion: { kind: 'resource', key: 'mygo/hero/nod' }, expression: 'smile',
    });
  });

  it('browses and clears assets without exposing a manual path input', () => {
    const onChange = vi.fn();
    render(<InlineFilePicker presentation="asset" value="background/old.png" onChange={onChange} importKindOverride="background" />);
    expect(screen.queryByText('手动输入路径')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /old\.png/ }));
    fireEvent.click(screen.getByRole('button', { name: '使用选中资源' }));
    expect(onChange).toHaveBeenLastCalledWith('background/library.png');
    fireEvent.click(screen.getByRole('button', { name: '清除资源' }));
    expect(onChange).toHaveBeenLastCalledWith('');
  });

  it('uses the speaker model at the companion time and authors full resource keys with explicit previews', async () => {
    const onChange = vi.fn();
    const document = companionDocument(5, [{ id: 'enter', type: 'characterPresence', time: 3,
      params: { mode: 'enter', id: 'hero', model: 'figure/hero/summer.model.json' } }]);
    render(<CompanionPerformancePickers
      {...pickerProps(document)}
      onChange={onChange}
    />);
    await waitFor(() => expect(state.adapter.readModel).toHaveBeenCalledWith('figure/hero/summer.model.json'));
    await waitFor(() => expect(screen.getByRole('combobox', { name: '动作' }).textContent).not.toContain('加载中'));
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    fireEvent.click(await screen.findByRole('button', { name: '预览 nod' }));
    const frame = await screen.findByTitle('动作预览模型') as HTMLIFrameElement;
    const preview = vi.spyOn(frame.contentWindow!, 'postMessage');
    fireEvent.load(frame);
    await waitFor(() => expect(preview).toHaveBeenCalledWith(expect.objectContaining({
      modelUrl: 'asset://localhost/figure/hero/summer.model.json', kind: 'motion', key: 'mygo/hero/nod',
    }), '*'));
    expect(state.adapter.playMotion).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'nod' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('motion', { kind: 'resource', key: 'mygo/hero/nod' }));
    fireEvent.click(screen.getByRole('combobox', { name: '表情' }));
    fireEvent.click(await screen.findByRole('button', { name: 'smile' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('expression', 'smile'));
  });

  it('discards late model results when the companion target changes', async () => {
    let finishHero!: (data: { motions: string[]; expressions: string[] }) => void;
    state.adapter.readModel.mockImplementation((path: string) => path.includes('/hero/')
      ? new Promise((resolve) => { finishHero = resolve; })
      : Promise.resolve({ motions: ['side_wave'], expressions: [] }));
    const document = companionDocument();
    const props = pickerProps(document);
    const view = render(<CompanionPerformancePickers {...props} />);
    document.statements[0].companions![0].params = { target: 'side' };
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: '动作' }).textContent).not.toContain('加载中'));
    await act(async () => { finishHero({ motions: ['hero_nod'], expressions: [] }); });
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    expect(await screen.findByRole('button', { name: 'side_wave' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'hero_nod' })).toBeNull();
  });

  it('discards a pending selection when the bound speaker changes before validation completes', async () => {
    const document = companionDocument();
    const onChange = vi.fn();
    const view = render(<CompanionPerformancePickers {...pickerProps(document)} onChange={onChange} />);
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    const option = await screen.findByRole('button', { name: 'nod' });
    let complete: ((data: { motions: string[]; expressions: string[] }) => void) | undefined;
    state.adapter.readModel.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    fireEvent.click(option);
    await waitFor(() => expect(complete).toBeTypeOf('function'));
    const line = document.statements[0];
    if (line.type !== 'dialogue') throw new Error('Expected dialogue');
    line.params.speakerId = 'side';
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} onChange={onChange} />);
    await act(async () => { complete?.({ motions: ['mygo/hero/nod'], expressions: [] }); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('cancels a pending selection when the user closes and reopens the picker', async () => {
    const props = pickerProps(companionDocument());
    render(<CompanionPerformancePickers {...props} />);
    const trigger = screen.getByRole('combobox', { name: '动作' });
    fireEvent.click(trigger);
    const option = await screen.findByRole('button', { name: 'nod' });
    let complete!: (data: { motions: string[]; expressions: string[] }) => void;
    const pendingRead = new Promise<{ motions: string[]; expressions: string[] }>(resolve => { complete = resolve; });
    state.adapter.readModel.mockReturnValueOnce(pendingRead);
    fireEvent.click(option);
    await waitFor(() => expect(state.adapter.readModel).toHaveLastReturnedWith(pendingRead));

    state.adapter.readModel.mockResolvedValue({ motions: ['mygo/hero/nod', 'new-wave'], expressions: ['smile'] });
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    await screen.findByRole('button', { name: 'new-wave' });
    await act(async () => { complete({ motions: ['mygo/hero/nod'], expressions: ['smile'] }); });

    expect(props.onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'new-wave' })).not.toBeNull();
    expect(trigger.textContent).not.toContain('加载中');
    expect(screen.getByRole('button', { name: 'new-wave' }).hasAttribute('disabled')).toBe(false);
  });

  it('refreshes resources after companion moves, model changes, speaker changes and default model edits', async () => {
    const document = companionDocument(10, [{ id: 'enter', type: 'characterPresence', time: 8,
      params: { mode: 'enter', id: 'hero', model: 'figure/hero/summer.model.json' } }]);
    const props = pickerProps(document);
    const view = render(<CompanionPerformancePickers {...props} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: '动作' }).textContent).not.toContain('加载中'));
    expect(state.adapter.readModel).toHaveBeenLastCalledWith('figure/hero/summer.model.json');

    for (let index = 0; index < 5; index++) {
      view.rerender(<CompanionPerformancePickers {...props} onChange={vi.fn()} />);
    }
    expect(state.adapter.readModel).toHaveBeenCalledTimes(1);

    document.statements[1].companions![0].offset = -5;
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} />);
    await waitFor(() => expect(state.adapter.readModel).toHaveBeenLastCalledWith('figure/hero/default.model.json'));
    document.statements[0] = { id: 'enter', type: 'characterPresence', time: 3,
      params: { mode: 'enter', id: 'hero', model: 'figure/hero/winter.model.json' } };
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} />);
    await waitFor(() => expect(state.adapter.readModel).toHaveBeenLastCalledWith('figure/hero/winter.model.json'));

    document.statements[1].params = { speakerId: 'side', text: 'Hello', durationSeconds: 2 };
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} />);
    await waitFor(() => expect(state.adapter.readModel).toHaveBeenLastCalledWith('figure/side/model.json'));

    document.statements[1].params = { speakerId: 'hero', text: 'Hello', durationSeconds: 2 };
    document.statements[1].time = 5;
    document.meta.characters = [{ id: 'hero', name: '主角', model: 'figure/hero/new.model.json' }];
    view.rerender(<CompanionPerformancePickers {...pickerProps(document)} />);
    await waitFor(() => expect(state.adapter.readModel).toHaveBeenLastCalledWith('figure/hero/new.model.json'));
  });
});
