import { describe, expect, it, vi } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument, type CharacterMotionOutput, type SceneStatement } from '../api/types/semantic-scene';
import { materializePerformancePlaceholders } from '../services/ai-authoring/CharacterBindingPlan';
import { validatePerformanceResourceCapabilities } from '../services/ai-authoring/PerformanceCapabilityGate';
import type { SemanticScenePatchV1 } from '../api/types/semantic-scene-patch';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { createModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';
import { applySemanticScenePatch } from '../services/semantic-scene/SemanticScenePatch';
import { sceneDocumentCodec } from '../services/semantic-scene';
import { validateSemanticSceneStructure } from '../services/semantic-scene/SemanticSceneValidator';
import { EnhancementProcessorRunner } from '../services/ai-authoring/EnhancementProcessorRunner';
import type { AiProseLlmService } from '../services/ai-authoring/AiProseLlmService';
import { buildFormalStatementGroups, buildSingleSegmentSegmentation } from '../services/ai-authoring/FormalSceneEnhancementHost';

function makeDocument(model?: string): CurrentSceneDocument {
  return materializePerformancePlaceholders({
    schemaVersion: SCENE_SCHEMA_VERSION,
    sceneId: 'scene-1',
    meta: {
      title: 'Test',
      characters: [{ id: 'c1', name: 'Alice', ...(model ? { model } : {}) }],
    },
    statements: [{
      id: 'd0',
      time: 0,
      type: 'dialogue',
      params: {
        speakerId: 'c1',
        speaker: 'Alice',
        text: '你好。',
        durationSeconds: 1,
      },
    }],
  });
}

function withMotion(document: CurrentSceneDocument, motion: string): CurrentSceneDocument {
  return {
    ...document,
    statements: document.statements.map((statement) => statement.type !== 'dialogue'
      ? statement
      : {
          ...statement,
          companions: statement.companions?.map((companion) => companion.type !== 'characterPerformance'
            ? companion
            : { ...companion, params: { ...companion.params, motion: { kind: 'resource' as const, key: motion } } }),
        }),
  };
}

describe('validatePerformanceResourceCapabilities', async () => {
  it('rejects a motion that is absent from the configured model capability catalog', async () => {
    const diagnostics = await validatePerformanceResourceCapabilities(withMotion(makeDocument('alice.model3.json'), 'wave'), {
      hasModelConfigured: () => true,
      motionsForCharacter: () => ['idle'],
      expressionsForCharacter: () => [],
      capabilitiesReadyForCharacter: () => true,
    });

    expect(diagnostics.some((item) => item.code === 'motion_unavailable')).toBe(true);
  });

  it('rejects non-empty performance fields when no model is configured', async () => {
    const diagnostics = await validatePerformanceResourceCapabilities(withMotion(makeDocument(), 'wave'), {
      hasModelConfigured: () => false,
      motionsForCharacter: () => [],
      expressionsForCharacter: () => [],
      capabilitiesReadyForCharacter: () => true,
    });

    expect(diagnostics.some((item) => item.code === 'motion_without_model')).toBe(true);
  });

  it('keeps configured-but-unreadable models on the strict model_capabilities_unavailable error path', async () => {
    // A model IS configured but its capabilities are missing/unreadable → strict
    // resource error, distinct from the performance_capabilities_unavailable
    // field-level degrade warning produced for characters WITHOUT a model.
    const diagnostics = await validatePerformanceResourceCapabilities(withMotion(makeDocument('alice.model3.json'), 'wave'), {
      hasModelConfigured: () => true,
      motionsForCharacter: () => [],
      expressionsForCharacter: () => [],
      capabilitiesReadyForCharacter: () => false,
      capabilityErrorForCharacter: () => 'model file unreadable',
    });

    expect(diagnostics.some((item) => item.code === 'model_capabilities_unavailable')).toBe(true);
    expect(diagnostics.some((item) => item.code === 'motion_without_model')).toBe(false);
  });
});


function catalogFixture() {
  const model = (motions: string[], expressions: string[] = []) => JSON.stringify({ FileReferences: {
    Motions: Object.fromEntries(motions.map(key => [key, [{ File: `${key}.motion3.json` }]])),
    Expressions: expressions.map(Name => ({ Name, File: `${Name}.exp3.json` })),
  } });
  const files = new Map([
    ['default.model3.json', model(['idle'], ['neutral'])],
    ['outfit.model3.json', model(['wave'], ['smile'])],
    ['empty.model3.json', model([])],
    ['sub.model3.json', model(['sub-only'])],
    ['composite.wmdl', JSON.stringify({ modelRelativePath: 'default.model3.json', subModels: [{ modelRelativePath: 'sub.model3.json' }] })],
  ]);
  const readFile = vi.fn(async (path: string) => {
    const data = files.get(path);
    if (data === undefined) throw new Error(`Missing file: ${path}`);
    return { path, data };
  });
  const catalog = new Live2DPerformanceCatalog({ readFile }, async path => path);
  const port = createModelCapabilityPort(catalog);
  const document: CurrentSceneDocument = {
    schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'candidate',
    meta: { title: 'Candidate', characters: [{ id: 'hero', name: 'Hero', model: 'default.model3.json' }] },
    statements: [
      { id: 'before', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } },
      { id: 'change', type: 'characterPresence', time: 2, params: { mode: 'enter', id: 'hero', model: 'outfit.model3.json' } },
      { id: 'after', type: 'characterPerformance', time: 3, params: { target: 'hero', motion: '' } },
    ],
  };
  const gate = (candidate = document) => validatePerformanceResourceCapabilities(candidate, port);
  const apply = (operations: SemanticScenePatchV1['operations']) => applySemanticScenePatch(document, { version: 1, operations }).candidate;
  return { document, files, readFile, gate, apply, port, model };
}

function performance(id: string, time: number, motion: CharacterMotionOutput | '', expression?: string): SceneStatement {
  return { id, time, type: 'characterPerformance', params: { target: 'hero', motion, expression } };
}

describe('candidate-position performance gate', () => {
  it('awaits the position gate before requesting correction and accepts the corrected outfit selection', async () => {
    const f = catalogFixture();
    const patch = (line: number): SemanticScenePatchV1 => ({ version: 1, operations: [{
      kind: 'updateStatement', line, patch: { params: { motion: 'wave' } },
    }] });
    const correctEnhancementPatch = vi.fn(async () => ({ status: 'succeeded' as const, value: patch(3), correctionUsed: false }));
    const runner = new EnhancementProcessorRunner({
      modelCapabilities: f.port,
      llm: {
        enhancePerformance: vi.fn(async () => ({ status: 'succeeded', value: patch(1), correctionUsed: false })),
        correctEnhancementPatch,
      } as unknown as AiProseLlmService,
    });
    const result = await runner.runPerformance({
      document: f.document, segmentation: buildSingleSegmentSegmentation(buildFormalStatementGroups(f.document)),
    });
    expect(correctEnhancementPatch).toHaveBeenCalledWith(expect.objectContaining({
      failures: expect.arrayContaining([expect.objectContaining({ code: 'motion_unavailable' })]),
    }), undefined);
    expect(result.status).toBe('succeeded');
    expect(result.candidate.statements.find(statement => statement.id === 'after')?.params).toMatchObject({ motion: { kind: 'resource', key: 'wave' } });
  });

  it('accepts outfit-only motion and expression after an entrance, and rejects them before it', async () => {
    const f = catalogFixture();
    const patch = (line: number) => f.apply([{ kind: 'updateStatement', line, patch: { params: { motion: 'wave', expression: 'smile' } } }]);
    expect(await f.gate(patch(3))).toEqual([]);
    expect((await f.gate(patch(1))).map(item => [item.code, item.path])).toEqual([
      ['motion_unavailable', 'statement:before.params.motion'],
      ['expression_unavailable', 'statement:before.params.expression'],
    ]);
  });

  it('uses inserted and moved actions together with inserted and moved model switches', async () => {
    const f = catalogFixture();
    const inserted = f.apply([
      { kind: 'insertStatement', time: 4, statement: { type: 'characterPresence', params: { mode: 'enter', id: 'hero', model: 'default.model3.json' } } },
      { kind: 'insertStatement', time: 5, statement: { type: 'characterPerformance', params: { target: 'hero', motion: 'idle' } } },
    ]);
    expect(await f.gate(inserted)).toEqual([]);
    expect(await f.gate(f.apply([
      { kind: 'updateStatement', line: 1, patch: { params: { motion: 'wave' } } },
      { kind: 'moveLine', line: 1, time: 3 },
    ]))).toEqual([]);
    expect(await f.gate(f.apply([
      { kind: 'moveLine', line: 2, time: 0 },
      { kind: 'updateStatement', line: 3, patch: { params: { motion: 'wave' } } },
    ]))).toEqual([]);
    expect(await f.gate(f.apply([
      { kind: 'moveLine', line: 2, time: 4 },
      { kind: 'updateStatement', line: 3, patch: { params: { motion: 'wave' } } },
    ]))).toContainEqual(expect.objectContaining({ code: 'motion_unavailable' }));
    const swappedInsertion = f.apply([
      { kind: 'insertStatement', time: 0.5, statement: { type: 'characterPresence', params: { mode: 'enter', id: 'hero', model: 'outfit.model3.json' } } },
      { kind: 'insertStatement', time: 1, statement: { type: 'characterPerformance', params: { target: 'hero', motion: 'wave' } } },
    ]);
    expect(await f.gate(swappedInsertion)).toEqual([]);
  });

  it('resolves speaker companions at their effective time and validates explicit targets separately', async () => {
    const f = catalogFixture();
    f.document.meta.characters!.push({ id: 'other', name: 'Other', model: 'default.model3.json' });
    f.document.statements.push({
      id: 'dialogue', type: 'dialogue', time: 1,
      params: { speakerId: 'hero', text: 'Hello', durationSeconds: 2 },
      companions: [
        { id: 'start', type: 'characterPerformance', anchor: 'start', offset: 0, params: { target: '$speaker', motion: { kind: 'resource', key: 'idle' } } },
        { id: 'end', type: 'characterPerformance', anchor: 'end', offset: 0, params: { target: '$speaker', motion: { kind: 'resource', key: 'wave' }, expression: 'smile' } },
        { id: 'other', type: 'characterPerformance', anchor: 'end', offset: 0, params: { target: 'other', motion: { kind: 'resource', key: 'wave' } } },
      ],
    });
    expect((await f.gate()).map(item => item.path)).toEqual(['statement:dialogue.companion:other.params.motion']);
    const moved = f.apply([
      { kind: 'updateCompanion', line: 7, patch: { params: { motion: '' } } },
      { kind: 'moveLine', line: 5, time: 3 },
      { kind: 'updateCompanion', line: 5, patch: { params: { motion: 'wave' } } },
      { kind: 'insertCompanion', parentLine: 4, companion: { anchor: 'end', offset: 0, type: 'characterPerformance', params: { target: '$speaker', motion: 'wave' } } },
    ]);
    expect(await f.gate(moved)).toEqual([]);
    expect(await f.gate(f.apply([
      { kind: 'updateCompanion', line: 7, patch: { params: { motion: '' } } },
      { kind: 'moveLine', line: 6, time: 1 },
    ]))).toContainEqual(expect.objectContaining({ code: 'motion_unavailable', path: 'statement:dialogue.companion:end.params.motion' }));
  });

  it('honors canonical order for same-time entrances and inserted actions', async () => {
    const f = catalogFixture();
    f.document.statements = [
      performance('early', 2, { kind: 'resource', key: 'idle' }),
      f.document.statements[1],
      performance('late', 2, { kind: 'resource', key: 'wave' }),
    ];
    expect(await f.gate()).toEqual([]);
    const inserted = (beforeLine?: number) => f.apply([{
      kind: 'insertStatement', time: 2, beforeLine,
      statement: { type: 'characterPerformance', params: { target: 'hero', motion: 'wave' } },
    }]);
    expect(await f.gate(inserted())).toEqual([]);
    expect(await f.gate(inserted(2))).toContainEqual(expect.objectContaining({ code: 'motion_unavailable' }));
  });

  it('distinguishes unconfigured, empty, failed, unsupported and missing targets, and retries reads', async () => {
    const f = catalogFixture();
    f.document.statements = [performance('act', 0, { kind: 'resource', key: 'wave' }, 'smile')];
    const character = f.document.meta.characters![0];
    character.model = undefined;
    expect((await f.gate()).map(item => item.code)).toEqual(['motion_without_model', 'expression_without_model']);
    character.model = 'empty.model3.json';
    expect((await f.gate()).map(item => item.code)).toEqual(['motion_unavailable', 'expression_unavailable']);
    character.model = 'deleted.model3.json';
    expect(await f.gate()).toContainEqual(expect.objectContaining({ code: 'model_capabilities_unavailable', message: expect.stringContaining('Missing file') }));
    f.files.set('deleted.model3.json', f.model(['wave'], ['smile']));
    expect(await f.gate()).toEqual([]);
    character.model = 'composite.wmdl';
    f.document.statements = [performance('act', 0, { kind: 'resource', key: 'sub-only' })];
    expect(await f.gate()).toContainEqual(expect.objectContaining({ code: 'performance_selection_unsupported' }));
    f.document.meta.characters = [];
    expect(await f.gate()).toContainEqual(expect.objectContaining({ code: 'performance_target_missing' }));
    f.document.statements = [{ id: 'act', time: 0, type: 'characterPerformance', params: { target: '$speaker', motion: { kind: 'resource', key: 'wave' } } }];
    expect(await f.gate()).toContainEqual(expect.objectContaining({ code: 'performance_target_unresolved' }));
    f.document.statements[0].time = -1;
    expect(await f.gate()).toContainEqual(expect.objectContaining({ code: 'performance_position_unsupported' }));
    f.document.statements = [{
      id: 'd', time: 0, type: 'dialogue', params: { text: 'Narration', durationSeconds: 1 },
      companions: [{ id: 'act', anchor: 'start', offset: 0, type: 'characterPerformance', params: { target: '$speaker', motion: { kind: 'resource', key: 'wave' } } }],
    }];
    expect(await f.gate()).toContainEqual(expect.objectContaining({ code: 'performance_target_unresolved', path: 'statement:d.companion:act.params.target' }));
  });

  it('reads and accepts inline custom tracks after deleting the source, while retaining duplicate-motion hints', async () => {
    const f = catalogFixture();
    const motion: CharacterMotionOutput = {
      kind: 'custom', durationSeconds: 1, fadeInSeconds: 0, derivedFrom: { key: 'deleted-motion' },
      tracks: [{ parameterId: 'UnknownParameter', keyframes: [{ time: 0, value: 1, segment: { type: 'linear' } }, { time: 1, value: 2 }] }],
    };
    f.document.statements = [performance('first', 0, motion), performance('repeat', 1, motion)];
    // Neither the model nor the original motion file is needed for source reading.
    f.files.clear();
    const saved = sceneDocumentCodec.parseAndValidate(JSON.parse(JSON.stringify(f.document)));
    expect(await f.gate(saved)).toEqual([]);
    expect(f.readFile).not.toHaveBeenCalled();
    expect(validateSemanticSceneStructure(saved)).toContainEqual(expect.objectContaining({ severity: 'warning', message: expect.stringContaining('重复动作 deleted-motion') }));
    expect(saved.statements[0].params).toMatchObject({ motion: { tracks: motion.tracks } });
  });

  it('refuses to apply a fixed-model key union across an outfit switch', async () => {
    const f = catalogFixture();
    const candidate = f.apply([{ kind: 'updateStatement', line: 3, patch: { params: { motion: 'wave' } } }]);
    const diagnostics = await validatePerformanceResourceCapabilities(candidate, {
      hasModelConfigured: () => true, motionsForCharacter: () => ['idle', 'wave'], expressionsForCharacter: () => [],
    });
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'performance_selection_unsupported' }));
  });

  it('shares a read session per validation pass across many characterPerformance events and rereads fresh next pass', async () => {
    const f = catalogFixture();
    f.document.statements = [
      ...Array.from({ length: 20 }, (_, i) => performance(`before_${i}`, i * 0.1, { kind: 'resource', key: 'idle' }, 'neutral')),
      { id: 'change', type: 'characterPresence', time: 5, params: { mode: 'enter', id: 'hero', model: 'outfit.model3.json' } },
      ...Array.from({ length: 20 }, (_, i) => performance(`after_${i}`, 6 + i * 0.1, { kind: 'resource', key: 'wave' }, 'smile')),
    ];
    expect(await f.gate()).toEqual([]);
    expect(f.readFile.mock.calls.map(([path]) => path)).toEqual(['default.model3.json', 'outfit.model3.json']);

    // Next validation pass must read fresh and observe disk edits immediately.
    f.files.set('outfit.model3.json', f.model(['idle'], ['smile']));
    const nextDiagnostics = await f.gate();
    expect(nextDiagnostics).toHaveLength(20);
    expect(nextDiagnostics.every(item => item.code === 'motion_unavailable')).toBe(true);
    expect(f.readFile.mock.calls.map(([path]) => path)).toEqual([
      'default.model3.json', 'outfit.model3.json',
      'default.model3.json', 'outfit.model3.json',
    ]);
  });
});
