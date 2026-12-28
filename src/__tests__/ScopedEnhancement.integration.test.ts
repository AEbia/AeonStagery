import { describe, expect, it, vi } from 'vitest';
import type { CurrentSceneDocument } from '../api/types/semantic-scene';
import type { SemanticSceneLineViewV1, SemanticScenePatchV1 } from '../api/types/semantic-scene-patch';
import type { ModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';
import { materializePerformancePlaceholders, projectDraftSemanticScene } from '../services/ai-authoring/CharacterBindingPlan';
import { FormalEnhancementOrchestrator } from '../services/ai-authoring/FormalEnhancementOrchestrator';
import { EnhancementProcessorRunner } from '../services/ai-authoring/EnhancementProcessorRunner';
import { beginFormalEnhancementRun, buildFormalStatementGroups, buildSingleSegmentSegmentation } from '../services/ai-authoring/FormalSceneEnhancementHost';
import { enhancementStageCheckpointFromSnapshot, replayEnhancementState, restoreEnhancementState } from '../services/ai-authoring/AiProseEnhancementRestore';
import { createAiProseEnhancementBaseFingerprint } from '../services/ai-authoring/AiProseEnhancementState';
import { createDraft, confirmMainCharacters, replacePreview, type DraftSession } from '../services/ai-authoring/AiProseDraftSession';
import { AiProseDraftPersistence } from '../services/ai-authoring/AiProseDraftPersistence';
import { buildPerformanceEnhancementPrompt } from '../services/ai-authoring/EnhancementPrompts';
import type { ScopedPerformanceCapabilityCatalog } from '../services/ai-authoring/ScopedPerformanceCapabilities';
import type { AiProseLlmService } from '../services/ai-authoring/AiProseLlmService';
import { TemplatePackageCatalog, createLoadedTemplatePackage } from '../services/template-package';
import { buildEnhancementCapabilityPorts } from '../ui/hooks/useEnhancementCapabilityPorts';
import { runDraftEnhancement } from '../ui/ai-prose/runDraftEnhancement';
import { createProjectAgentPerformanceCatalogResolver } from '../services/project-agent-service/ProjectAgentPerformanceCatalogResolver';
import { createPerformanceProfileProviderFromTemplatePackages } from '../services/template-package/TemplatePerformanceProfileProvider';
import { PerformanceSceneContext, type PerformanceSceneLocator } from '../services/live2d/PerformanceSceneContext';
import { modelDeclaration, performanceCatalogFixture } from './fixtures/performanceCatalog';

function document(): CurrentSceneDocument {
  return materializePerformancePlaceholders({
    schemaVersion: 5, sceneId: 'scene-1',
    meta: { title: 'Across outfits', characters: [{ id: 'hero', name: 'Hero', model: 'default.model3.json', variants: [{ name: 'unused', model: 'unused.model3.json' }] }] },
    statements: [
      { id: 'before', type: 'dialogue', time: 0, params: { speakerId: 'hero', text: 'Before', durationSeconds: 1 } },
      { id: 'swap', type: 'characterPresence', time: 2, params: { id: 'hero', mode: 'enter', model: 'outfit.model3.json' } },
      { id: 'after', type: 'dialogue', time: 3, params: { speakerId: 'hero', text: 'After', durationSeconds: 1 } },
    ],
  });
}

function profile(description = '挥手', id = 'profile-a') {
  return createLoadedTemplatePackage({
    manifestSchemaVersion: 2,
    template: { id, name: id, version: '1.0.0', compatibility: { sceneSchemaVersion: 5 } },
    performanceProfiles: [{ id: 'hero-performance', name: 'Hero', schemaVersion: 1, characters: [{ id: 'hero', motions: [{ key: 'wave', description }] }] }],
  }, { scope: 'user', packageRoot: `/templates/${id}` });
}

function fixture(motions = ['wave']) {
  const f = performanceCatalogFixture({ motions });
  f.files.set('outfit.model3.json', modelDeclaration(['wave'], ['smile']));
  const templates = new TemplatePackageCatalog([profile()]);
  let sourceRevision = 'project-and-mounts/v1';
  const ports = () => buildEnhancementCapabilityPorts({
    templatePackages: templates, performanceCatalog: f.catalog, sourceRevision: () => sourceRevision,
  });
  return { ...f, templates, ports, changeMount: () => { sourceRevision = 'project-and-mounts/v2'; } };
}

type PerformanceInput = { catalog: ScopedPerformanceCapabilityCatalog; lineView: SemanticSceneLineViewV1; storyText: string; unitKey: string };
function model(patch?: SemanticScenePatchV1) {
  const enhancePerformance = vi.fn(async (input: PerformanceInput) => ({
    status: 'succeeded' as const, correctionUsed: false,
    value: patch ?? { version: 1 as const, operations: [{
      kind: 'updateCompanion' as const,
      line: input.lineView.lines.find(line => line.type === 'characterPerformance' && line.time === 3)!.line,
      patch: { params: { motion: 'wave', expression: 'smile' } },
    }] },
  }));
  const llm = { enhancePerformance } as unknown as AiProseLlmService;
  return { llm, enhancePerformance };
}

async function run(doc: CurrentSceneDocument, port: ModelCapabilityPort, llm = model().llm) {
  const runner = new EnhancementProcessorRunner({ llm, modelCapabilities: port });
  return runner.runPerformance({ document: doc, segmentation: buildSingleSegmentSegmentation(buildFormalStatementGroups(doc)) });
}

function checkpoint(result: Awaited<ReturnType<typeof run>>) {
  return { version: 1 as const, baseFingerprint: 'base', performance: enhancementStageCheckpointFromSnapshot('performance', { ...result, status: result.status === 'no_changes' ? 'succeeded' : result.status }) };
}

describe('scoped enhancement integration', () => {
  it.each([true, false])('keeps exact-model descriptions and applicability through formal prompt and gate (shared key: %s)', async shared => {
    const f = fixture(shared ? ['wave'] : ['idle']);
    const template = f.templates.getPackages()[0]!;
    f.templates.setPackages([createLoadedTemplatePackage({ ...template.manifest, performanceAnnotations: [{
      schemaVersion: 1, id: 'outfit-exact', name: 'Outfit', annotations: [
        { id: 'turn', kind: 'motion', resource: { kind: 'modelEntry', model: 'outfit.model3.json', key: 'wave' }, description: '转身' },
        { id: 'face', kind: 'expression', resource: { kind: 'modelEntry', model: 'outfit.model3.json', key: 'smile' }, description: '微笑' },
      ],
    }] }, template.source)]);
    const doc = document();
    const llm = model();
    const binding = { sceneSessionEpoch: 0, documentVersion: 1 };
    const snapshot = beginFormalEnhancementRun({ binding, document: doc, segmentation: buildSingleSegmentSegmentation(buildFormalStatementGroups(doc)) });
    const result = await new FormalEnhancementOrchestrator({ llm: llm.llm, modelCapabilities: f.ports().modelCapabilityPort })
      .runPerformance({ snapshot, binding, document: doc });
    expect(result.performance?.status).toBe('succeeded');
    const input = llm.enhancePerformance.mock.calls[0]![0];
    expect(input.catalog.version).toBe(2);
    const before = input.catalog.groups.find(group => group.model === 'default.model3.json')!;
    const after = input.catalog.groups.find(group => group.model === 'outfit.model3.json')!;
    expect(before.lines.map(line => line.line)).toEqual([1, 2]);
    expect(after.lines.map(line => line.line)).toEqual([3, 4, 5]);
    expect(before.motions).toEqual(shared ? [{ key: 'wave', description: '挥手' }] : [{ key: 'idle' }]);
    expect(after.motions).toEqual([{ key: 'wave', description: '转身' }]);
    expect(after.expressions).toEqual([{ key: 'smile', description: '微笑' }]);
    expect(before.ranges[0]?.end).toEqual({ time: 2, statementOrder: 1, companionOrder: 0 });
    expect(after.ranges[0]?.start).toEqual(before.ranges[0]?.end);
    const prompt = buildPerformanceEnhancementPrompt(input).userPrompt;
    expect(prompt).toContain('outfit.model3.json');
    expect(prompt).not.toContain('unused.model3.json');
    expect(prompt).not.toContain('FileReferences');
    expect(prompt).not.toContain('declaration');
    if (!shared) {
      const invalid = model({ version: 1, operations: [{ kind: 'updateCompanion', line: 2, patch: { params: { motion: 'wave' } } }] });
      expect((await run(doc, f.ports().modelCapabilityPort, invalid.llm)).diagnostics).toContainEqual(expect.objectContaining({ code: 'motion_unavailable' }));
    }
  });

  it('keeps manual, enhancement and Agent choices aligned through same-time switches and speaker companions', async () => {
    const f = fixture();
    const template = f.templates.getPackages()[0]!;
    f.templates.setPackages([createLoadedTemplatePackage({ ...template.manifest, performanceAnnotations: [{
      schemaVersion: 1, id: 'exact', name: 'Exact', annotations: [{
        id: 'turn', kind: 'motion', resource: { kind: 'modelEntry', model: 'outfit.model3.json', key: 'wave' }, description: '转身',
      }],
    }] }, template.source)]);
    const doc: CurrentSceneDocument = { ...document(), statements: [
      { id: 'before', type: 'characterPerformance', time: 2, params: { target: 'hero', motion: '' } },
      { id: 'switch', type: 'characterPresence', time: 2, params: { id: 'hero', mode: 'enter', model: 'outfit.model3.json' } },
      { id: 'after', type: 'characterPerformance', time: 2, params: { target: 'hero', motion: '' } },
      { id: 'dialogue', type: 'dialogue', time: 2, params: { speakerId: 'hero', text: 'Hello', durationSeconds: 1 }, companions: [
        { id: 'gesture', type: 'characterPerformance', anchor: 'start', offset: 0, params: { target: '$speaker', motion: '' } },
      ] },
    ] };
    const original = structuredClone(doc);
    const provider = createPerformanceProfileProviderFromTemplatePackages(f.templates.getPackages());
    const agent = createProjectAgentPerformanceCatalogResolver({ getSceneSnapshot: () => doc, catalog: f.catalog, profileProvider: provider });
    const cases: readonly [Extract<PerformanceSceneLocator, { kind: 'statement' | 'companion' }>, string, string][] = [
      [{ kind: 'statement', statementId: 'before' }, 'default.model3.json', '挥手'],
      [{ kind: 'statement', statementId: 'after' }, 'outfit.model3.json', '转身'],
      [{ kind: 'companion', statementId: 'dialogue', companionId: 'gesture' }, 'outfit.model3.json', '转身'],
    ];
    for (const [locator, model, description] of cases) {
      const manual = await f.catalog.query({ context: new PerformanceSceneContext(doc), locator, profileProvider: provider });
      const selection = f.catalog.resolveSelection(manual, { kind: 'saved', resourceKind: 'motion', key: 'wave' });
      expect(selection).toMatchObject({ ok: true, value: { kind: 'resource', key: 'wave' }, entry: { identity: { model } } });
      const enhancement = await f.ports().modelCapabilityPort.queryAt({ document: doc, locator });
      expect(enhancement.motions).toEqual([{ key: 'wave', description }]);
      const queried = await agent.resolve({ characterId: 'hero', purpose: 'apply', position: locator });
      expect(queried.ok).toBe(true);
      if (!queried.ok) throw new Error(queried.message);
      expect(queried.value.catalog.characters[0]?.motions).toEqual([
        { key: 'wave', model, status: 'selectable', value: { kind: 'resource', key: 'wave' }, description },
      ]);
    }
    expect(doc).toEqual(original);
  });

  it.each(['description', 'template-order', 'template-enabled', 'default-model', 'model-file', 'mount', 'position'] as const)(
    'reuses unchanged checkpoints and invalidates them after %s changes', async change => {
      const f = fixture();
      let doc = document();
      if (change === 'template-order') f.templates.setPackages([profile(), profile('挥手', 'profile-b')]);
      const original = await run(doc, f.ports().modelCapabilityPort);
      const llm = model();
      const resume = (port: ModelCapabilityPort) => new EnhancementProcessorRunner({ llm: llm.llm, modelCapabilities: port, restoredUnits: original.units })
        .runPerformance({ document: doc, segmentation: buildSingleSegmentSegmentation(buildFormalStatementGroups(doc)) });
      expect((await resume(f.ports().modelCapabilityPort)).status).toBe('succeeded');
      expect(llm.enhancePerformance).not.toHaveBeenCalled();
      let port = f.ports().modelCapabilityPort;
      switch (change) {
        case 'description': f.templates.setPackages([profile('新的挥手说明')]); break;
        case 'template-order': f.templates.setPackages([...f.templates.getPackages()].reverse()); break;
        case 'template-enabled': port = buildEnhancementCapabilityPorts({ performanceCatalog: f.catalog, templatePackages: f.templates, enabledTemplateIds: [] }).modelCapabilityPort; break;
        case 'default-model':
          f.files.set('new-default.model3.json', modelDeclaration(['wave']));
          doc = { ...doc, meta: { ...doc.meta, characters: [{ id: 'hero', name: 'Hero', model: 'new-default.model3.json' }] } };
          break;
        case 'model-file': f.files.set('outfit.model3.json', modelDeclaration(['wave', 'new-key'], ['smile'])); break;
        case 'mount': f.changeMount(); break;
        case 'position': doc = { ...doc, statements: doc.statements.map(statement => statement.id === 'swap' ? { ...statement, time: 2.5 } : statement) }; break;
      }
      const replayed = await replayEnhancementState({ document: doc, state: checkpoint(original), ports: { modelCapabilities: port } });
      expect(replayed.state.performance?.units[0]?.status).toBe('retryableFailed');
      expect(replayed.candidate).toEqual(doc);
      await resume(port);
      expect(llm.enhancePerformance).toHaveBeenCalledTimes(1);
    },
  );

  it('revalidates candidate-position permissions even when the authored fingerprint still matches', async () => {
    const f = fixture();
    const doc = document();
    const port = f.ports().modelCapabilityPort;
    const original = await run(doc, port);
    const resolveSelectionAt = vi.fn<ModelCapabilityPort['resolveSelectionAt']>(async () => ({ ok: false, reason: 'failed', revision: 'unavailable' }));
    const replayed = await replayEnhancementState({ document: doc, state: checkpoint(original), ports: { modelCapabilities: { ...port, resolveSelectionAt } } });
    expect(resolveSelectionAt).toHaveBeenCalledWith(expect.objectContaining({ locator: { kind: 'companion', statementId: 'after', companionId: expect.any(String) } }));
    expect(replayed.state.performance?.units[0]?.status).toBe('retryableFailed');
    expect(replayed.candidate).toEqual(doc);
  });

  it('bounds each unit to its models while preserving an end-anchored companion beyond the core interval', async () => {
    const f = fixture(['idle']);
    const base = document();
    const doc: CurrentSceneDocument = {
      ...base,
      statements: base.statements.map(statement => statement.type === 'dialogue' && statement.id === 'before'
        ? { ...statement, params: { ...statement.params, durationSeconds: 4 }, companions: [
          ...(statement.companions ?? []),
          { id: 'end-reaction', type: 'characterPerformance', anchor: 'end', offset: 0, params: { target: '$speaker', motion: '' } },
        ] }
        : statement),
    };
    const llm = model({ version: 1, operations: [] });
    const result = await new EnhancementProcessorRunner({ llm: llm.llm, modelCapabilities: f.ports().modelCapabilityPort })
      .runPerformance({ document: doc, segmentation: {
        segmentKeys: ['seg-0', 'seg-1', 'seg-2'], narrativeBoundaries: [
          { key: 'seg-0', startGroupIndex: 0, endGroupIndexExclusive: 1 },
          { key: 'seg-1', startGroupIndex: 1, endGroupIndexExclusive: 2 },
          { key: 'seg-2', startGroupIndex: 2, endGroupIndexExclusive: 3 },
        ],
      } });
    expect(result.status).toBe('no_changes');
    const inputs = new Map(llm.enhancePerformance.mock.calls.map(([input]) => [input.unitKey, input.catalog]));
    const first = inputs.get('seg-0')!;
    expect(first.groups.find(group => group.model === 'outfit.model3.json')).toMatchObject({
      ranges: [], lines: [{ line: 3, position: { time: 4, statementOrder: 0, companionOrder: 2 } }],
    });
    expect(first.groups.find(group => group.model === 'default.model3.json')?.ranges[0]?.end.time).toBe(2);
    expect(inputs.get('seg-1')?.groups.find(group => group.model === 'default.model3.json')).toMatchObject({
      lines: [], ranges: [{ start: { time: 2, statementOrder: -1 }, end: { time: 2, statementOrder: 1 } }],
    });
    expect(inputs.get('seg-2')?.groups.map(group => group.model)).toEqual(['outfit.model3.json']);
  });

  it('blocks unreadable models before an LLM call and invalidates successful empty-patch checkpoints on restore', async () => {
    const f = fixture();
    const doc = document();
    const llm = model({ version: 1, operations: [] });
    const original = await run(doc, f.ports().modelCapabilityPort, llm.llm);
    expect(original.status).toBe('no_changes');
    f.files.delete('outfit.model3.json');
    const failedModel = model();
    const failed = await run(doc, f.ports().modelCapabilityPort, failedModel.llm);
    expect(failed.status).toBe('retryableFailed');
    expect(failedModel.enhancePerformance).not.toHaveBeenCalled();
    const replayed = await replayEnhancementState({ document: doc, state: checkpoint(original), ports: { modelCapabilities: f.ports().modelCapabilityPort } });
    expect(replayed.state.performance?.units[0]?.status).toBe('retryableFailed');
    f.files.set('outfit.model3.json', modelDeclaration(['wave'], ['smile']));
    expect((await replayEnhancementState({ document: doc, state: checkpoint(original), ports: { modelCapabilities: f.ports().modelCapabilityPort } })).state.performance?.units[0]?.status).toBe('succeeded');
  });

  it('runs prose enhancement, persists it, and reopens the draft with fresh scoped queries and candidate gates', async () => {
    const f = fixture(['idle']);
    const base = { ...document(), statements: document().statements.filter(statement => statement.id === 'swap') };
    let draft = confirmMainCharacters(createDraft({ sceneId: base.sceneId, sourceText: 'Before\nAfter', anchorMode: 'zero' }), ['Hero']);
    draft = replacePreview(draft, {
      anchorTime: 0, durationSeconds: 4,
      statements: [0, 3].map((time, statementIndex) => ({
        speaker: 'Hero', text: time ? 'After' : 'Before', time, durationSeconds: 1,
        segmentIndex: 0, statementIndex, gapSecondsToNext: 0,
      })),
    });
    const llm = model();
    const stagePlan = await runDraftEnhancement({
      document: base, documentVersion: 1, currentDraft: draft, composition: { llm: llm.llm },
      capabilityPorts: f.ports(), enableActing: true, enableCinematic: false,
      getCurrentDraft: () => draft, commitDraft: next => { draft = next; }, onMessage: () => {},
    });
    expect(stagePlan?.stages).toHaveLength(1);
    expect(llm.enhancePerformance.mock.calls[0]?.[0].catalog.groups).toHaveLength(2);
    const files = new Map<string, string>();
    const persistence = new AiProseDraftPersistence({
      exists: async path => files.has(path),
      readFile: async path => ({ data: files.get(path)! }),
      writeFile: async (path, data) => { files.set(path, data); },
      replaceFile: async (from, to) => { files.set(to, files.get(from)!); files.delete(from); },
      ensureDir: async () => {}, join: (...parts) => parts.join('/'), dirname: path => path.slice(0, path.lastIndexOf('/')),
    });
    const project = { projectRoot: '/project', assetRoots: { project: 'assets' } };
    await persistence.saveCheckpoint(project, draft);
    const reopen = async () => {
      const loaded = await persistence.loadResult(project, base.sceneId);
      if (loaded.status !== 'loaded') throw new Error(loaded.status);
      const saved: DraftSession = loaded.draft;
      const bindingPlan = saved.characterBindingPlan;
      if (bindingPlan?.status !== 'ready') throw new Error('Expected ready binding plan');
      const projected = projectDraftSemanticScene({ baseDocument: base, plan: bindingPlan, confirmedMainCharacters: saved.confirmedMainCharacters, previewStatements: saved.preview!.statements });
      const state = restoreEnhancementState({ state: saved.enhancement!, baseFingerprint: createAiProseEnhancementBaseFingerprint(saved), currentBindingPlan: saved.characterBindingPlan });
      return replayEnhancementState({ document: projected, state, ports: { modelCapabilities: f.ports().modelCapabilityPort } });
    };
    const restored = await reopen();
    expect(restored.state.performance?.units[0]?.status, JSON.stringify(restored.state.performance?.units[0]?.diagnostics)).toBe('succeeded');
    const after = restored.candidate.statements.find(statement => statement.type === 'dialogue' && statement.time === 3);
    expect(after?.companions?.[0]?.params).toMatchObject({ motion: { kind: 'resource', key: 'wave' }, expression: 'smile' });
    f.changeMount();
    expect((await reopen()).state.performance?.units[0]?.status).toBe('retryableFailed');
  });
});
