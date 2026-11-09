/**
 * @vitest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionInspector } from '../ui/timeline/ActionInspector';
import { TimelineStatementRow, type TimelineStatementRowCommands } from '../ui/timeline/TimelineStatementRow';
import { readSemanticTimelineSnapshot } from '../ui/timeline/useSemanticTimelineSnapshot';
import { sceneStatementCompiler } from '../services/semantic-scene/SceneStatementCompiler';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument, type SceneStatement } from '../api/types/semantic-scene';
import { isLightingTarget, type LightingTarget } from '../api/types/lighting-target';

const testState = vi.hoisted(() => {
  const semanticDocument = {
    schemaVersion: 4 as const,
    sceneId: 'scene_1',
    meta: {
      title: 'Inspector model loading',
      characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }],
    },
    statements: [{
      id: 'dialogue_1',
      time: 1,
      type: 'dialogue' as const,
      params: { speakerId: 'sakiko', text: 'hello', durationSeconds: 1 },
    }],
  };

  const readModel = vi.fn(async (_path: string) => ({ motions: ['idle'], expressions: ['smile'] }));
  const prepareDialogueStyle = vi.fn(async () => ({}));
  return {
    semanticDocument: semanticDocument as any,
    defaultSemanticDocument: semanticDocument,
    compiledScene: null as any,
    currentProject: null as any,
    prepareDialogueStyle,
    readModel,
    semanticAuthoring: { author: vi.fn(async () => ({ createdStatementIds: ['created-dependency'] })) },
    customMotionConversion: { convert: vi.fn() },
    projectWorkspace: {
      getCurrentProject: () => testState.currentProject,
      subscribe: vi.fn(() => () => {}),
      prepareDialogueStyle,
    },
    playbackAdapter: {
      getCurrentTime: vi.fn(() => 4),
      seek: vi.fn(),
      subscribeTime: vi.fn(() => () => {}),
    },
    characterAdapter: {
      readModel,
      hasCharacter: vi.fn(() => true),
      playMotion: vi.fn(),
      sampleMotion: vi.fn(async () => ({})),
      stopAllMotions: vi.fn(),
      setExpression: vi.fn(),
    },
  };
});


const catalogServices = {
  projectResources: { getCurrentProject: () => ({}), resolveForRead: async (reference: string) => reference },
  fileAccess: { readFile: async (path: string) => {
    const data = await testState.readModel(path);
    return { path, data: JSON.stringify({ FileReferences: {
      Motions: Object.fromEntries(data.motions.map(key => [key, []])),
      Expressions: data.expressions.map(Name => ({ Name })),
    } }) };
  } },
};

vi.mock('../ui/context/AppContext', () => ({
  useApp: () => ({
    stores: { editor: { setCopyBuffer: vi.fn() } },
    services: {
      semanticAuthoring: testState.semanticAuthoring,
      projectWorkspace: testState.projectWorkspace,
      customMotionConversion: testState.customMotionConversion,
      templatePackages: {
        getSummaries: () => [{
          id: 'aeonstagery.default',
          name: 'AeonStagery Default Templates',
          version: '2.0.0',
          scope: 'builtin',
          dialogueStyles: [
            { id: 'glass', name: 'Premium Glass', renderer: 'glass' },
            { id: 'minimal', name: 'Minimal', renderer: 'minimal' },
            { id: 'classic', name: 'Classic', renderer: 'classic' },
            { id: 'immersive-subtitle', name: 'Immersive Subtitle', renderer: 'image-dialogue-v1' },
          ],
        }, {
          id: 'webgal.mygo.v3_1_0.portable',
          name: 'MyGO Portable',
          version: '3.1.0',
          scope: 'community',
          dialogueStyles: [{ id: 'mygo.static.v3_1_1', name: 'MyGO v3.1.1 Static', renderer: 'image-dialogue-v1' }],
        }],
      },
    },
  }),
  useOptionalApp: () => ({ services: {
    projectWorkspace: testState.projectWorkspace,
    ...catalogServices,
  } }),
  useCharacterAdapter: () => testState.characterAdapter,
  useCollaborationPresence: () => ({ peers: [] }),
  useDocumentStore: () => ({
    getCurrentSceneDocumentSnapshot: () => testState.semanticDocument,
    getCompiledSceneSnapshot: () => testState.compiledScene,
  }),
  usePlaybackAdapter: () => testState.playbackAdapter,
  useSceneAssetService: () => undefined,
  useResourceAuthoringService: () => undefined,
}));

vi.mock('../ui/store/storeHooks', () => ({
  useSemanticDocument: () => ({ document: testState.semanticDocument, filePath: null }),
  useValidationIssues: () => ({ issues: [], loading: false }),
  useCustomMotionEditingSnapshot: () => ({ state: 'closed', target: null, session: null }),
}));

describe('ActionInspector', () => {
  beforeEach(() => {
    testState.semanticDocument = testState.defaultSemanticDocument;
    testState.compiledScene = null;
    testState.currentProject = null;
    testState.prepareDialogueStyle.mockReset();
    testState.characterAdapter.sampleMotion.mockReset().mockResolvedValue({});
    testState.customMotionConversion.convert.mockReset();
    testState.semanticAuthoring.author.mockClear();
    testState.playbackAdapter.getCurrentTime.mockReturnValue(4);
  });

  it.each([true, false])('loads models at the selected source position across same-time changes (compiled: %s)', async (compiled) => {
    const document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'model-positions',
      meta: testState.defaultSemanticDocument.meta,
      statements: [
        { id: 'before', time: 4, type: 'characterPerformance', params: { target: 'sakiko', motion: '' } },
        { id: 'line', time: 4, type: 'dialogue', params: { speakerId: 'sakiko', text: 'Hello', durationSeconds: 2 }, companions: [
          { id: 'attached', type: 'characterPerformance', anchor: 'end', offset: -2, params: { target: '$speaker', motion: '' } },
        ] },
        { id: 'change', time: 4, type: 'characterPresence', params: { id: 'sakiko', mode: 'enter', model: 'models/summer.model3.json' } },
        { id: 'after', time: 4, type: 'characterPerformance', params: { target: 'sakiko', motion: '' } },
      ],
    };
    const snapshot = () => readSemanticTimelineSnapshot({
      getCurrentSceneDocumentSnapshot: () => document,
      getCompiledSceneSnapshot: () => compiled ? sceneStatementCompiler.compile(document) : null,
    });
    const props = (id: string) => {
      const semanticSnapshot = snapshot();
      const selected = semanticSnapshot.items.find((item) => item.source.id === id);
      if (!selected) throw new Error(`Missing source ${id}`);
      return {
        semanticSnapshot, sceneData: { sceneId: document.sceneId, meta: document.meta, timeline: [] },
        selectedActionIds: { [selected.id]: true }, setSelectedIds: vi.fn(), updateAction: vi.fn(),
        updateParam: vi.fn(), replaceSourceParams: vi.fn(), deleteAction: vi.fn(), onClose: vi.fn(),
      };
    };
    testState.readModel.mockClear();
    const view = render(<ActionInspector {...props('before')} />);
    await waitFor(() => expect(testState.readModel).toHaveBeenLastCalledWith('models/sakiko.model3.json'));
    view.rerender(<ActionInspector {...props('after')} />);
    await waitFor(() => expect(testState.readModel).toHaveBeenLastCalledWith('models/summer.model3.json'));
    view.rerender(<ActionInspector {...props('attached')} />);
    await waitFor(() => expect(testState.readModel).toHaveBeenLastCalledWith('models/sakiko.model3.json'));
    document.statements[1].companions![0].offset = -1;
    view.rerender(<ActionInspector {...props('attached')} />);
    await waitFor(() => expect(testState.readModel).toHaveBeenLastCalledWith('models/summer.model3.json'));
  });

  it.each(['motion', 'expression'] as const)('opens a large %s list in the property inspector without mounting the entire catalog', async kind => {
    const resources = {
      motions: Array.from({ length: 1000 }, (_, index) => `motion-${index}`),
      expressions: Array.from({ length: 1000 }, (_, index) => `expression-${index}`),
    };
    testState.readModel.mockResolvedValueOnce(resources).mockResolvedValueOnce(resources).mockResolvedValueOnce(resources);
    const document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'large-inspector-catalog',
      meta: testState.defaultSemanticDocument.meta,
      statements: [{ id: 'performance', time: 0, type: 'characterPerformance',
        params: { target: 'sakiko', motion: '', expression: '' } }],
    };
    const semanticSnapshot = readSemanticTimelineSnapshot({
      getCurrentSceneDocumentSnapshot: () => document,
      getCompiledSceneSnapshot: () => null,
    });
    const replaceSourceParams = vi.fn();
    const view = render(<ActionInspector
      semanticSnapshot={semanticSnapshot}
      sceneData={{ sceneId: document.sceneId, meta: document.meta, timeline: [] }}
      selectedActionIds={{ performance: true }} setSelectedIds={vi.fn()}
      updateAction={vi.fn()} updateParam={vi.fn()} replaceSourceParams={replaceSourceParams}
      deleteAction={vi.fn()} onClose={vi.fn()}
    />);
    fireEvent.click(screen.getByTestId(`action-param-${kind}`));
    await screen.findByRole('button', { name: `${kind}-0` });
    expect(view.baseElement.querySelectorAll('[data-resource-row]').length).toBeLessThanOrEqual(40);
    fireEvent.click(screen.getByRole('combobox', { name: '名称区段' }));
    fireEvent.click(screen.getByRole('option', { name: `${kind}-990 — ${kind}-999` }));
    expect(screen.getByRole('button', { name: `${kind}-999` })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `${kind}-999` }));
    await waitFor(() => expect(replaceSourceParams).toHaveBeenCalledWith('performance', {
      target: 'sakiko', motion: kind === 'motion' ? { kind: 'resource', key: 'motion-999' } : '',
      expression: kind === 'expression' ? 'expression-999' : '',
    }));
  });

  it('preserves companion edits made while a resource selection is being validated', async () => {
    let document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'pending-resource-selection',
      meta: testState.defaultSemanticDocument.meta,
      statements: [{
        id: 'line', time: 1, type: 'dialogue',
        params: { speakerId: 'sakiko', text: 'Hello', durationSeconds: 2 },
        companions: [{
          id: 'performance', type: 'characterPerformance', anchor: 'start', offset: 0,
          params: { target: '$speaker', expression: 'smile' },
        }],
      }],
    };
    const inspector = () => {
      const semanticSnapshot = readSemanticTimelineSnapshot({
        getCurrentSceneDocumentSnapshot: () => document,
        getCompiledSceneSnapshot: () => null,
      });
      return <ActionInspector
        semanticSnapshot={semanticSnapshot}
        sceneData={{ sceneId: document.sceneId, meta: document.meta, timeline: [] }}
        selectedActionIds={{ line: true }} setSelectedIds={vi.fn()}
        updateAction={vi.fn()} updateParam={vi.fn()} replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()} onClose={vi.fn()}
      />;
    };
    const view = render(inspector());
    fireEvent.click(screen.getByRole('combobox', { name: '动作' }));
    const option = await screen.findByRole('button', { name: 'idle' });
    let complete!: (data: { motions: string[]; expressions: string[] }) => void;
    const pendingRead = new Promise<{ motions: string[]; expressions: string[] }>(resolve => { complete = resolve; });
    testState.readModel.mockReturnValueOnce(pendingRead);
    fireEvent.click(option);
    await waitFor(() => expect(testState.readModel).toHaveLastReturnedWith(pendingRead));

    document = structuredClone(document);
    const performance = document.statements[0].companions![0];
    if (performance.type !== 'characterPerformance') throw new Error('Expected performance companion');
    performance.params.expression = 'angry';
    view.rerender(inspector());
    await act(async () => { complete({ motions: ['idle'], expressions: ['smile', 'angry'] }); });

    expect(testState.semanticAuthoring.author).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: 'update-dialogue-companion',
      locator: { statementId: 'line', companionId: 'performance' },
      patch: { params: { target: '$speaker', expression: 'angry', motion: { kind: 'resource', key: 'idle' } } },
    }));
  });

  it.each(['blur', 'post'] as const)('selects arbitrary characters and environment layers for %s', async (effect) => {
    const document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION,
      sceneId: 'lighting-targets',
      meta: testState.defaultSemanticDocument.meta,
      statements: [
        { id: 'fog', time: 0, type: 'environmentLayer', params: { mode: 'set', layerId: 'fog', label: '前景雾', file: 'fog.png' } },
        { id: 'mist', time: 0, type: 'environmentLayer', params: { mode: 'set', layerId: 'unnamed-mist', file: 'effects/白雾.png' } },
        { id: 'lighting', time: 1, type: 'lighting', params: { effect, mode: 'set' } },
      ],
    };
    testState.semanticDocument = document;
    const compiled = sceneStatementCompiler.compile(document);
    testState.compiledScene = compiled;
    const actionId = compiled.actions[compiled.actions.length - 1].id;
    const replaceSourceParams = vi.fn();
    render(<ActionInspector
      sceneData={{ sceneId: document.sceneId, meta: document.meta, timeline: [] }}
      selectedActionIds={{ [actionId]: true }} setSelectedIds={vi.fn()}
      updateAction={vi.fn()} updateParam={vi.fn()} replaceSourceParams={replaceSourceParams}
      deleteAction={vi.fn()} onClose={vi.fn()}
    />);
    const target = screen.getByRole('combobox', { name: '作用目标' });
    await act(async () => { fireEvent.click(target); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: '全部环境图层' })); });
    expect(replaceSourceParams).toHaveBeenLastCalledWith(actionId, expect.objectContaining({
      effect, target: { kind: 'group', group: 'environmentLayers' },
    }));
    await act(async () => { fireEvent.click(target); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'fog' })); });
    expect(replaceSourceParams).toHaveBeenLastCalledWith(actionId, expect.objectContaining({ effect, target: { kind: 'environmentLayer', id: 'fog' } }));
    await act(async () => { fireEvent.click(target); });
    const resourceOption = screen.getByRole('option', { name: 'unnamed-mist' });
    expect(resourceOption.getAttribute('title')).toBe('effects/白雾.png');
    await act(async () => { fireEvent.click(resourceOption); });
    expect(replaceSourceParams).toHaveBeenLastCalledWith(actionId, expect.objectContaining({ effect, target: { kind: 'environmentLayer', id: 'unnamed-mist' } }));
    await act(async () => { fireEvent.click(target); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'Sakiko' })); });
    expect(replaceSourceParams).toHaveBeenLastCalledWith(actionId, expect.objectContaining({ effect, target: { kind: 'character', id: 'sakiko' } }));
  });

  it.each(['blur', 'post'] as const)('keeps the inline %s target picker usable after selecting panorama', async (effect) => {
    let target: LightingTarget = { kind: 'character', id: 'sakiko' };
    const refreshDocument = () => {
      const document: CurrentSceneDocument = {
        schemaVersion: SCENE_SCHEMA_VERSION,
        sceneId: 'inline-lighting-targets',
        meta: testState.defaultSemanticDocument.meta,
        statements: [{ id: 'lighting', time: 1, type: 'lighting', params: { effect, mode: 'set', target } }],
      };
      testState.semanticDocument = document;
      const compiledScene = sceneStatementCompiler.compile(document);
      testState.compiledScene = compiledScene;
      return { document, compiledScene };
    };
    const { document, compiledScene } = refreshDocument();
    const actionId = compiledScene.actions[0].id;
    const replaceSourceParams = vi.fn((_id: string, params: Record<string, unknown>) => {
      if (!isLightingTarget(params.target)) throw new Error('Expected a valid lighting target');
      target = params.target;
      refreshDocument();
    });
    const inspector = () => <ActionInspector
      presentation="inline"
      sceneData={{ sceneId: document.sceneId, meta: document.meta, timeline: [] }}
      selectedActionIds={{ [actionId]: true }} setSelectedIds={vi.fn()}
      updateAction={vi.fn()} updateParam={vi.fn()} replaceSourceParams={replaceSourceParams}
      deleteAction={vi.fn()} onClose={vi.fn()}
    />;
    const view = render(inspector());
    fireEvent.click(screen.getByRole('combobox', { name: '作用目标' }));
    fireEvent.click(screen.getByRole('option', { name: '全景' }));
    expect(target).toBe(effect === 'blur' ? 'global' : 'panorama');
    await act(async () => { view.rerender(inspector()); });

    const panoramaPicker = screen.getByRole('combobox', { name: '作用目标' });
    expect(panoramaPicker.textContent).toBe('全景');
    fireEvent.click(panoramaPicker);
    fireEvent.click(screen.getByRole('option', { name: 'Sakiko' }));
    expect(target).toEqual({ kind: 'character', id: 'sakiko' });
    await act(async () => { view.rerender(inspector()); });
    expect(screen.getByRole('combobox', { name: '作用目标' }).textContent).toBe('Sakiko');
  });

  it('loads model metadata only once when its own state updates', async () => {
    testState.readModel.mockClear();

    render(
      <ActionInspector
        sceneData={{
          sceneId: 'scene_1',
          meta: testState.semanticDocument.meta,
          timeline: [],
        }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(testState.readModel).toHaveBeenCalledWith('models/sakiko.model3.json');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(testState.readModel).toHaveBeenCalledTimes(1);
  });

  it('adds a lifecycle target dependency for the selected start statement at the playhead', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: {
        title: 'Inspector dependency command',
        durationSeconds: 10,
        characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }],
      },
      statements: [
        { id: 'enter_sakiko', time: 1, type: 'characterPresence', params: { mode: 'enter', id: 'sakiko' } },
        { id: 'exit_sakiko', time: 8, type: 'characterPresence', params: { mode: 'exit', id: 'sakiko' } },
      ],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ enter_sakiko: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '添加角色变换' }));

    await waitFor(() => expect(testState.semanticAuthoring.author).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'insert-statement',
      anchorTime: 4,
      statement: expect.objectContaining({
        type: 'characterTransform',
        params: expect.objectContaining({ id: 'sakiko', durationSeconds: 1 }),
      }),
    })));
  });

  it('inspects ordinary statements without StateSpan aggregate UI', () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: { title: 'Inspector ordinary statement', durationSeconds: 20 },
      statements: [
        {
          id: 'enter_sakiko',
          time: 2,
          type: 'characterPresence',
          params: { mode: 'enter', id: 'sakiko', durationSeconds: 0.5 },
        },
        {
          id: 'exit_sakiko',
          time: 8,
          type: 'characterPresence',
          params: { mode: 'exit', id: 'sakiko', durationSeconds: 1 },
        },
      ],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [
        {
          id: 'compiled_enter_sakiko',
          time: 2,
          action: 'addCharacter',
          params: { id: 'sakiko', duration: 0.5 },
          source: { statementId: 'enter_sakiko', outputKey: 'primary' },
        },
        {
          id: 'compiled_exit_sakiko',
          time: 8,
          action: 'removeCharacter',
          params: { id: 'sakiko', duration: 1 },
          source: { statementId: 'exit_sakiko', outputKey: 'primary' },
        },
      ],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_enter_sakiko: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const root = document.querySelector('.selected-action-inspector');
    expect(root?.getAttribute('data-state-span-view')).toBeNull();
    expect(screen.queryByTestId('state-span-lifecycle-summary')).toBeNull();
    expect(screen.queryByTestId('state-span-transition-controls')).toBeNull();
    expect(screen.queryByTestId('state-span-derived-end-inspector')).toBeNull();
  });

  it('offers narrator binding and saves it without a speaker', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: {
        title: 'Speakerless narrator',
        durationSeconds: 20,
        characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }],
      },
      statements: [{
        id: 'narration_1',
        time: 2,
        type: 'dialogue',
        params: { speakerId: 'sakiko', speaker: 'Sakiko', text: '旁白原文', durationSeconds: 2 },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_narration_1',
        id: 'compiled_narration_1',
        time: 2,
        action: 'dialogue',
        params: { speakerId: 'sakiko', speaker: 'Sakiko', text: '旁白原文', duration: 2 },
        source: { statementId: 'narration_1', outputKey: 'primary' },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_narration_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('action-param-speakerId')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('action-param-speakerId'));
    });
    expect(screen.getByRole('option', { name: '旁白' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: '旁白' }));
    });

    expect(replaceSourceParams).toHaveBeenCalledWith('compiled_narration_1', {
      text: '旁白原文',
      durationSeconds: 2,
    });
    expect(testState.semanticAuthoring.author).not.toHaveBeenCalled();
  });

  it('applies the project image dialogue style to an existing dialogue', async () => {
    const presentation = {
      renderer: 'image-dialogue-v1',
      textbox: { image: 'images/templates/mygo/textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
      namebox: { image: 'images/templates/mygo/namebox.svg', x: 150, y: 714, width: 430, height: 90 },
      text: { x: 176, y: 830, maxWidth: 1510, fontFamily: 'MyGO JiangCheng' },
    };
    testState.currentProject = {
      metadata: {
        templates: {
          enabledTemplateIds: ['webgal.mygo.v3_1_0.portable'],
          defaults: { dialogueStyleId: 'mygo.static.v3_1_1' },
          dialoguePresentation: presentation,
        },
      },
    };
    testState.prepareDialogueStyle.mockResolvedValue({ dialoguePresentation: presentation });
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'Dialogue style', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_1',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2, template: 'glass' },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('对话框样式'));
    fireEvent.click(screen.getByRole('option', { name: /MyGO v3\.1\.1 Static/ }));

    await waitFor(() => expect(replaceSourceParams).toHaveBeenCalledWith('dialogue_1', {
      text: 'hello',
      durationSeconds: 2,
      presentation,
    }));
  });

  it('clears an image presentation when switching an existing dialogue to a built-in style', () => {
    const presentation = {
      renderer: 'image-dialogue-v1',
      textbox: { image: 'images/templates/mygo/textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
      text: { x: 176, y: 830, maxWidth: 1510 },
    };
    testState.currentProject = {
      metadata: {
        templates: {
          enabledTemplateIds: ['webgal.mygo.v3_1_0.portable'],
          defaults: { dialogueStyleId: 'mygo.static.v3_1_1' },
          dialoguePresentation: presentation,
        },
      },
    };
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'Dialogue style', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_1',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2, presentation },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('对话框样式'));
    fireEvent.click(screen.getByRole('option', { name: /经典/ }));

    expect(replaceSourceParams).toHaveBeenCalledWith('dialogue_1', {
      text: 'hello',
      durationSeconds: 2,
      template: 'classic',
    });
  });

  it('shows the dialogue box style control when a dialogue has no stored style fields', () => {
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'Dialogue without style fields', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_without_style',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2 },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_without_style: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByLabelText('对话框样式')).toBeTruthy();
  });

  it('lists and materializes an enabled template dialogue style directly from the Inspector', async () => {
    const presentation = {
      renderer: 'image-dialogue-v1',
      styleId: 'mygo.static.v3_1_1',
      textbox: { image: 'images/templates/mygo/textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
      text: { x: 176, y: 830, maxWidth: 1510 },
    };
    testState.currentProject = {
      metadata: {
        templates: {
          enabledTemplateIds: ['webgal.mygo.v3_1_0.portable'],
          defaults: { dialogueStyleId: 'glass' },
        },
      },
    };
    testState.prepareDialogueStyle.mockResolvedValue({ dialoguePresentation: presentation });
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'Direct template style', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_1',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2 },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('对话框样式'));
    expect(screen.getByRole('option', { name: 'MyGO v3.1.1 Static' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /MyGO Portable/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: 'MyGO v3.1.1 Static' }));

    await waitFor(() => expect(testState.prepareDialogueStyle).toHaveBeenCalledWith('mygo.static.v3_1_1'));
    expect(replaceSourceParams).toHaveBeenCalledWith('dialogue_1', {
      text: 'hello',
      durationSeconds: 2,
      presentation,
    });
  });

  it('does not duplicate built-in dialogue styles from enabled template manifests', () => {
    testState.currentProject = {
      metadata: {
        templates: {
          enabledTemplateIds: ['aeonstagery.default', 'webgal.mygo.v3_1_0.portable'],
          defaults: { dialogueStyleId: 'glass' },
        },
      },
    };
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'No duplicate built-ins', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_1',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2 },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('对话框样式'));
    expect(screen.getAllByRole('option', { name: /玻璃/ })).toHaveLength(1);
    expect(screen.getAllByRole('option', { name: /极简/ })).toHaveLength(1);
    expect(screen.getAllByRole('option', { name: /经典/ })).toHaveLength(1);
    expect(screen.getAllByRole('option', { name: '沉浸字幕' })).toHaveLength(1);
    expect(screen.queryByRole('option', { name: 'Premium Glass' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Minimal' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Classic' })).toBeNull();
  });

  it('persists the selected typewriter subtitle style on the dialogue source', () => {
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'Typewriter style selection', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_1',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2, style: 'instant' },
      }],
    };
    const replaceSourceParams = vi.fn();

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText('字幕样式'));
    fireEvent.click(screen.getByRole('option', { name: '打字机' }));

    expect(replaceSourceParams).toHaveBeenCalledWith('dialogue_1', expect.objectContaining({ style: 'typewriter' }));
  });

  it('does not expose internal presentation asset paths as Inspector fields', () => {
    const presentation = {
      renderer: 'image-dialogue-v1',
      styleId: 'mygo.static.v3_1_1',
      textbox: { image: 'images/templates/mygo/textbox.svg', x: 120, y: 792, width: 1680, height: 248 },
      namebox: { image: 'images/templates/mygo/namebox.svg', x: 150, y: 714, width: 430, height: 90 },
      text: { fontFile: 'images/templates/mygo/dialogue.ttf', x: 176, y: 830, maxWidth: 1510 },
    };
    testState.semanticDocument = {
      schemaVersion: 3,
      sceneId: 'scene_1',
      meta: { title: 'Internal presentation fields', durationSeconds: 20 },
      statements: [{
        id: 'dialogue_1',
        time: 2,
        type: 'dialogue',
        params: { text: 'hello', durationSeconds: 2, presentation },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ dialogue_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByText('presentation.textbox.image')).toBeNull();
    expect(screen.queryByText('presentation.namebox.image')).toBeNull();
    expect(screen.queryByText('presentation.text.fontFile')).toBeNull();
  });

  function renderPlayMotionInspector(motion: string) {
    testState.readModel.mockResolvedValue({ motions: ['idle', 'wave'], expressions: [] });
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: {
        title: 'Motion preview',
        durationSeconds: 20,
        characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }],
      },
      statements: [{
        id: 'motion_1',
        time: 2,
        type: 'characterPerformance',
        params: { target: 'sakiko', motion: { kind: 'resource', key: motion } },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_motion_1',
        id: 'compiled_motion_1',
        time: 2,
        action: 'playMotion',
        params: { id: 'sakiko', motion },
        source: { statementId: 'motion_1', outputKey: 'motion' },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_motion_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );
  }

  it('does not play a motion while the option list is hovered', async () => {
    testState.characterAdapter.playMotion.mockClear();
    renderPlayMotionInspector('idle');

    await waitFor(() => expect(screen.getByTestId('action-param-motion')).toBeTruthy());
    fireEvent.click(screen.getByTestId('action-param-motion'));

    fireEvent.mouseEnter(await screen.findByRole('button', { name: 'wave' }));
    fireEvent.mouseLeave(screen.getByRole('group', { name: '可选项' }));

    expect(testState.characterAdapter.playMotion).not.toHaveBeenCalled();
  });

  it('previews a motion in its own window and keeps it open on list leave', async () => {
    testState.characterAdapter.playMotion.mockClear();
    renderPlayMotionInspector('idle');

    await waitFor(() => expect(screen.getByTestId('action-param-motion')).toBeTruthy());
    fireEvent.click(screen.getByTestId('action-param-motion'));

    fireEvent.click(await screen.findByRole('button', { name: '预览 wave' }));
    const frame = await screen.findByTitle('动作预览模型');
    expect(testState.characterAdapter.playMotion).not.toHaveBeenCalled();

    fireEvent.mouseLeave(screen.getByRole('group', { name: '可选项' }));
    expect(screen.getByTitle('动作预览模型')).toBe(frame);
    expect(testState.characterAdapter.playMotion).not.toHaveBeenCalled();
  });

  it('closes the preview of an empty motion selection without stopping stage motions', async () => {
    testState.characterAdapter.playMotion.mockClear();
    testState.characterAdapter.stopAllMotions.mockClear();
    renderPlayMotionInspector('');

    await waitFor(() => expect(screen.getByTestId('action-param-motion')).toBeTruthy());
    fireEvent.click(screen.getByTestId('action-param-motion'));

    fireEvent.click(await screen.findByRole('button', { name: '预览 wave' }));
    await screen.findByTitle('动作预览模型');

    fireEvent.mouseLeave(screen.getByRole('group', { name: '可选项' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭角色预览' }));
    await waitFor(() => expect(screen.queryByTitle('动作预览模型')).toBeNull());
    expect(testState.characterAdapter.stopAllMotions).not.toHaveBeenCalled();
    expect(testState.characterAdapter.playMotion).not.toHaveBeenCalled();
  });

  it('samples and estimates conversion at project FPS when the scene has no FPS', async () => {
    const motion = {
      kind: 'custom',
      durationSeconds: 2,
      fadeInSeconds: 0,
      derivedFrom: { key: 'wave.mtn' },
      tracks: [{ parameterId: 'ANGLE', keyframes: [{ time: 0, value: 0 }] }],
    };
    testState.currentProject = { metadata: { videoFormat: { width: 1920, height: 1080, fps: 30 } } };
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: { title: 'Motion FPS', characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }] },
      statements: [{ id: 'motion_1', time: 2, type: 'characterPerformance', params: { target: 'sakiko', motion } }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        id: 'compiled_motion_1',
        time: 2,
        action: 'playMotion',
        params: { id: 'sakiko' },
        sourceParams: testState.semanticDocument.statements[0].params,
        semanticType: 'characterPerformance',
        source: { statementId: 'motion_1', outputKey: 'primary' },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_motion_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '重新转换…' }));

    await waitFor(() => {
      expect(testState.characterAdapter.sampleMotion).toHaveBeenCalledWith('sakiko', 'wave.mtn', {
        fps: 30,
        zeroSourceFades: true,
      });
    });
    expect(screen.getByText('约 60 帧')).toBeTruthy();
  });

  it('does not offer narrator option for character action id select', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: {
        title: 'Character action id',
        durationSeconds: 20,
        characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }],
      },
      statements: [{
        id: 'transform_1',
        time: 2,
        type: 'characterTransform',
        params: { id: 'sakiko', durationSeconds: 1 },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_transform_1',
        id: 'compiled_transform_1',
        time: 2,
        action: 'transformCharacter',
        params: { id: 'sakiko', duration: 1 },
        source: { statementId: 'transform_1', outputKey: 'primary' },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_transform_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const idSelect = screen.getByTestId('action-param-id');
    expect(idSelect).toBeTruthy();
    await act(async () => {
      fireEvent.click(idSelect);
    });

    expect(screen.queryByRole('option', { name: '旁白' })).toBeNull();
    expect(screen.getByRole('option', { name: /Sakiko/ })).toBeTruthy();
  });

  it('updates semantic source params when changing transition on character presence', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: {
        title: 'Presence transition',
        durationSeconds: 20,
        characters: [{ id: 'sakiko', name: 'Sakiko', model: 'models/sakiko.model3.json' }],
      },
      statements: [{
        id: 'enter_1',
        time: 2,
        type: 'characterPresence',
        params: { mode: 'enter', id: 'sakiko', transition: 'none' },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_enter_1',
        id: 'compiled_enter_1',
        time: 2,
        action: 'addCharacter',
        params: { id: 'sakiko', enter: 'none' },
        semanticType: 'characterPresence',
        sourceParams: { mode: 'enter', id: 'sakiko', transition: 'none' },
        source: { statementId: 'enter_1', outputKey: 'primary' },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_enter_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const transitionSelect = screen.getByText(/无 \(立即出现\)/);
    expect(transitionSelect).toBeTruthy();
    await act(async () => {
      fireEvent.click(transitionSelect);
    });
    const fadeInOption = screen.getByRole('option', { name: /淡入/ });
    await act(async () => {
      fireEvent.click(fadeInOption);
    });

    expect(replaceSourceParams).toHaveBeenCalledWith('compiled_enter_1', {
      mode: 'enter',
      id: 'sakiko',
      transition: 'fadeIn',
    });
  });

  it('updates an environment layer using the exact ID entered without generating a label', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: { title: 'Env layer test', durationSeconds: 20 },
      statements: [{
        id: 'env_1',
        time: 2,
        type: 'environmentLayer',
        params: { layerId: 'background' },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_env_1',
        id: 'compiled_env_1',
        time: 2,
        action: 'setEnvironmentLayer',
        params: { layerId: 'background' },
        source: { statementId: 'env_1', outputKey: 'primary' },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_env_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole('textbox', { name: '环境图层 ID' }) as HTMLInputElement;
    expect(input.value).toBe('background');
    fireEvent.mouseDown(input);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'custom-sky' } });
    fireEvent.blur(input);

    expect(replaceSourceParams).toHaveBeenCalledWith('compiled_env_1', {
      layerId: 'custom-sky',
    });
  });

  it('shows the literal environment layer ID instead of its display label', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: { title: 'Env layer clear test', durationSeconds: 20 },
      statements: [{
        id: 'env_1',
        time: 2,
        type: 'environmentLayer',
        params: { layerId: 'custom-sky', label: '夕阳天空' },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_env_1',
        id: 'compiled_env_1',
        time: 2,
        action: 'setEnvironmentLayer',
        params: { layerId: 'custom-sky', label: '夕阳天空' },
        source: { statementId: 'env_1', outputKey: 'primary' },
      }],
    };

    const replaceSourceParams = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: testState.compiledScene.actions as any }}
        selectedActionIds={{ compiled_env_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={replaceSourceParams}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByRole('textbox', { name: '环境图层 ID' }) as HTMLInputElement;
    expect(input.value).toBe('custom-sky');
    fireEvent.mouseDown(input);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'other-layer' } });
    fireEvent.blur(input);

    expect(replaceSourceParams).toHaveBeenCalledWith('compiled_env_1', {
      layerId: 'other-layer', label: '夕阳天空',
    });
  });

  it('allows image layer coordinates outside the normalized stage bounds', () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: { title: 'Image layer coordinates', durationSeconds: 20 },
      statements: [{
        id: 'image_1',
        time: 2,
        type: 'graphicLayer',
        params: {
          kind: 'image',
          mode: 'set',
          id: 'overlay',
          file: 'images/overlay.png',
          position: [-0.5, 1.5],
        },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_image_1',
        id: 'compiled_image_1',
        time: 2,
        action: 'addImage',
        params: { id: 'overlay', file: 'images/overlay.png', position: [-0.5, 1.5] },
        source: { statementId: 'image_1', outputKey: 'primary' },
      }],
    };

    const updateParam = vi.fn();
    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_image_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={updateParam}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const x = screen.getByRole('spinbutton', { name: 'X' });
    const y = screen.getByRole('spinbutton', { name: 'Y' });
    expect(x.getAttribute('aria-valuemin')).toBeNull();
    expect(x.getAttribute('aria-valuemax')).toBeNull();
    expect(y.getAttribute('aria-valuemin')).toBeNull();
    expect(y.getAttribute('aria-valuemax')).toBeNull();

    fireEvent.keyDown(x, { key: 'Enter' });
    const input = document.querySelector('input.scrubbable-input-mode') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '-0.75' } });
    fireEvent.blur(input);
    expect(updateParam).toHaveBeenCalledWith('compiled_image_1', 'position', [-0.75, 1.5], false);
  });

  it('displays custom ease on camera path keyframe as a custom option', async () => {
    testState.semanticDocument = {
      schemaVersion: 4,
      sceneId: 'scene_1',
      meta: { title: 'Camera path custom ease', durationSeconds: 20 },
      statements: [{
        id: 'cam_path_1',
        time: 2,
        type: 'camera',
        params: {
          mode: 'path',
          keyframes: [
            { time: 0, position: [0, 0], zoom: 1, rotation: 0 },
            { time: 1, position: [0.5, 0.5], zoom: 1.2, rotation: 0, ease: 'power4.inOut' },
          ],
        },
      }],
    };
    testState.compiledScene = {
      sceneId: 'scene_1',
      meta: testState.semanticDocument.meta,
      actions: [{
        _id: 'compiled_cam_path_1',
        id: 'compiled_cam_path_1',
        time: 2,
        action: 'cameraPath',
        params: {
          keyframes: [
            { time: 0, position: [0, 0], zoom: 1, rotation: 0 },
            { time: 1, position: [0.5, 0.5], zoom: 1.2, rotation: 0, ease: 'power4.inOut' },
          ],
        },
        source: { statementId: 'cam_path_1', outputKey: 'primary' },
      }],
    };

    render(
      <ActionInspector
        sceneData={{ sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] }}
        selectedActionIds={{ compiled_cam_path_1: true }}
        setSelectedIds={vi.fn()}
        updateAction={vi.fn()}
        updateParam={vi.fn()}
        replaceSourceParams={vi.fn()}
        deleteAction={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('power4.inOut (自定义)')).toBeTruthy();
  });

  it.each<{ statement: SceneStatement; pickerName: string; role: 'combobox' | 'textbox' }>([
    { statement: { id: 'enter', time: 0, type: 'characterPresence', params: { mode: 'enter', id: 'sakiko' } }, pickerName: '模型变体', role: 'combobox' },
    { statement: { id: 'environment', time: 0, type: 'environmentLayer', params: { mode: 'set', layerId: 'background', file: 'background/room.png' } }, pickerName: '资源路径', role: 'textbox' },
    { statement: { id: 'image', time: 0, type: 'graphicLayer', params: { kind: 'image', mode: 'set', id: 'poster', file: 'images/poster.png' } }, pickerName: '图片文件', role: 'textbox' },
    { statement: { id: 'audio', time: 0, type: 'audio', params: { role: 'bgm', mode: 'play', file: 'bgm/theme.ogg' } }, pickerName: '音频文件', role: 'textbox' },
    { statement: { id: 'animation', time: 0, type: 'customAnimation', params: { target: 'sakiko', file: 'animation/effect.html', durationSeconds: 1 } }, pickerName: '动画文件', role: 'textbox' },
    { statement: { id: 'performance', time: 0, type: 'characterPerformance', params: { target: 'sakiko', motion: { kind: 'resource', key: 'idle' }, expression: 'smile' } }, pickerName: '动作名称', role: 'combobox' },
  ])('keeps one resource editor when expanding a $statement.type row', async ({ statement, pickerName, role }) => {
    const document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION,
      sceneId: 'inline-resources',
      meta: testState.defaultSemanticDocument.meta,
      statements: [statement],
    };
    testState.semanticDocument = document;
    testState.compiledScene = sceneStatementCompiler.compile(document);
    const semanticSnapshot = readSemanticTimelineSnapshot({
      getCurrentSceneDocumentSnapshot: () => document,
      getCompiledSceneSnapshot: () => testState.compiledScene,
    });
    const commands: TimelineStatementRowCommands = {
      setDropTarget: vi.fn(), setDragOverGapIndex: vi.fn(), setDraggingActionId: vi.fn(),
      dropRootStatementAt: vi.fn(), handleTimeEdit: vi.fn(), handleDeleteItem: vi.fn(),
      commitInlineParams: vi.fn(), playAction: vi.fn(), deleteActions: vi.fn(), copyActions: vi.fn(),
      blockOfflineAuthoring: vi.fn(), setActiveGapMenu: vi.fn(), gapInsertPendingRef: { current: false },
      handleSelect: vi.fn(), setSelectedIds: vi.fn(), toggleExpand: vi.fn(),
    };
    const props = {
      action: semanticSnapshot.actions[0], realIdx: 0,
      sceneData: { sceneId: document.sceneId, meta: document.meta, timeline: [] },
      semanticSnapshot, commands, allowInlineExpand: true, searchActive: false,
      isSelected: false, isRevealed: false, animateExpansion: false,
      isOfflineEditingBlocked: false, draggingActionId: null, gapActive: false, gapDragOver: false,
    };
    const row = render(<TimelineStatementRow {...props} isExpanded={false} />);
    expect(screen.getAllByRole(role, { name: pickerName })).toHaveLength(1);
    const filePickers = row.container.querySelectorAll('.inline-file-picker').length;

    await act(async () => { row.rerender(<TimelineStatementRow {...props} isExpanded />); });
    expect(screen.getAllByRole(role, { name: pickerName })).toHaveLength(1);
    expect(row.container.querySelectorAll('.inline-file-picker')).toHaveLength(filePickers);
    if (statement.type === 'characterPerformance') {
      expect(screen.getAllByRole('combobox', { name: '表情名' })).toHaveLength(1);
      expect(screen.getByRole('button', { name: '转为自定义动作…' })).toBeTruthy();
      fireEvent.click(screen.getByRole('combobox', { name: pickerName }));
      fireEvent.click(await screen.findByRole('button', { name: '预览 idle' }));
      await screen.findByTitle('动作预览模型');
      expect(testState.characterAdapter.playMotion).not.toHaveBeenCalled();
    }
    await act(async () => { row.unmount(); });
  });

  it('renders the action header only in the docked panel, not in script-action priority', async () => {
    const props = {
      sceneData: { sceneId: 'scene_1', meta: testState.semanticDocument.meta, timeline: [] },
      selectedActionIds: { dialogue_1: true },
      setSelectedIds: vi.fn(),
      updateAction: vi.fn(),
      updateParam: vi.fn(),
      replaceSourceParams: vi.fn(),
      deleteAction: vi.fn(),
      onClose: vi.fn(),
    };

    const panel = render(<ActionInspector {...props} />);
    expect(panel.container.querySelector('.selected-action-header')).toBeTruthy();
    await act(async () => { panel.unmount(); });

    const inline = render(<ActionInspector {...props} presentation="inline" closeMode="close" />);
    // 剧本动作优先模式：语句行本身已提供标题/时间/播放/删除，头部不再渲染。
    expect(inline.container.querySelector('.selected-action-header')).toBeNull();
    // The property form still expands under the statement row.
    expect(inline.container.querySelector('.selected-action-inspector__content')).toBeTruthy();
    await act(async () => { inline.unmount(); });
  });
});
