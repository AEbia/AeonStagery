import { describe, expect, it } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { createProjectAgentPerformanceCatalogResolver } from '../services/project-agent-service/ProjectAgentPerformanceCatalogResolver';
import { ProjectAgentReadTools } from '../services/project-agent/ProjectAgentReadTools';
import { ProjectAgentWriteTools } from '../services/project-agent/ProjectAgentWriteTools';
import { ProjectAgentTaskState } from '../services/project-agent/ProjectAgentTaskState';
import type { ProjectAgentReadPorts, ProjectAgentWritePorts } from '../services/project-agent/ProjectAgentPorts';
import { createProjectAgentAuthoringGate } from '../services/project-agent-service/ProjectAgentAuthoringGate';
import { runProjectAgentSceneValidation } from '../services/project-agent-service/ProjectAgentSceneValidation';
import { createModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';

function harness() {
  let document: CurrentSceneDocument = { schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 's', meta: { title: 'S', characters: [
    { id: 'a', name: 'A', model: 'base.model3.json', variants: [{ name: 'outfit', model: 'outfit.model3.json' }] },
  ] }, statements: [
    { id: 'enter', time: 0, type: 'characterPresence', params: { mode: 'enter', id: 'a', model: 'base.model3.json', durationSeconds: 0 } },
    { id: 'early', time: 0, type: 'characterPerformance', params: { target: 'a', blink: { enabled: true } } },
    { id: 'exit', time: 0.5, type: 'characterPresence', params: { mode: 'exit', id: 'a', durationSeconds: 0 } },
    { id: 'change', time: 1, type: 'characterPresence', params: { mode: 'enter', id: 'a', model: 'outfit.model3.json', durationSeconds: 0 } },
    { id: 'late', time: 2, type: 'characterPerformance', params: { target: 'a', blink: { enabled: true } } },
    { id: 'dialogue', time: 2, type: 'dialogue', params: { speakerId: 'a', text: 'Hi', durationSeconds: 1 }, companions: [
      { id: 'gesture', anchor: 'end', offset: -0.5, type: 'characterPerformance', params: { target: '$speaker', blink: { enabled: true } } },
    ] },
  ] };
  let version = 1;
  let commits = 0;
  const catalog = new Live2DPerformanceCatalog({ readFile: async path => ({ path, data: JSON.stringify({ Version: 3, FileReferences: {
    Moc: 'm.moc3', Textures: [], Motions: { [path === 'base.model3.json' ? 'baseOnly' : 'outfitOnly']: [{ File: 'm.motion3.json' }] },
  } }) }) }, async reference => reference);
  const resolver = createProjectAgentPerformanceCatalogResolver({ getSceneSnapshot: () => document, catalog, profileProvider: null });
  const taskState = new ProjectAgentTaskState();
  const ports: ProjectAgentReadPorts = {
    overview: { getOverview: () => ({ projectId: 'p', name: 'P', assetRoots: {}, projectVersion: 1, scenes: [] }) },
    files: { listFiles: () => [] }, text: { readText: () => ({ lines: [], binary: false }) },
    textSearch: { searchText: () => [] }, resources: { searchResources: () => [] },
    resourceInspect: { inspectResource: reference => ({ reference, exists: true, scope: 'project', bindable: true, kind: 'live2dModel' }) },
    scene: { getSnapshot: () => ({ document, version }) }, validation: { validate: () => [] },
  };
  const read = new ProjectAgentReadTools({ ports, taskState });
  read.setPerformanceCatalogResolver(resolver);
  const validate = createProjectAgentAuthoringGate({ validateStructure: runProjectAgentSceneValidation,
    inspectResource: ports.resourceInspect.inspectResource, performanceCapabilities: createModelCapabilityPort(catalog) });
  const writePorts: ProjectAgentWritePorts = { scene: ports.scene, validation: { validate }, authoring: { commit: request => {
    document = request.candidate; version++; commits++; return { version };
  } } };
  const write = new ProjectAgentWriteTools({ taskState, ports: writePorts });
  return { read, write, get document() { return document; }, get commits() { return commits; },
    restoredWrite() {
      const restoredState = new ProjectAgentTaskState();
      restoredState.bindSceneRead(document, version);
      return new ProjectAgentWriteTools({ taskState: restoredState, ports: writePorts });
    },
  };
}

describe('Agent position capability queries and final writes', () => {
  it('resolves target rows, same-time insertions and speaker companions and rejects unresolvable targets', async () => {
    const { read } = harness();
    const early = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'statement', statementId: 'early' }, models: ['outfit.model3.json'] });
    expect(early.ok && early.data.entries).toEqual([expect.objectContaining({ model: 'base.model3.json', key: 'baseOnly', value: { kind: 'resource', key: 'baseOnly' } })]);
    const late = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'statement', statementId: 'late' } });
    expect(late.ok && late.data.entries).toEqual([expect.objectContaining({ model: 'outfit.model3.json', key: 'outfitOnly' })]);
    const before = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'insert-statement', beforeStatementId: 'change', time: 1, target: 'a' } });
    expect(before.ok && before.data.entries[0]?.model).toBe('base.model3.json');
    const after = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'insert-statement', time: 1, target: 'a' } });
    expect(after.ok && after.data.entries[0]?.model).toBe('outfit.model3.json');
    const companion = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'companion', statementId: 'dialogue', companionId: 'gesture' } });
    expect(companion.ok && companion.data.entries[0]?.model).toBe('outfit.model3.json');
    const insertedCompanion = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'insert-companion', statementId: 'dialogue', beforeCompanionId: 'gesture', anchor: 'start', offset: -2, target: '$speaker' } });
    expect(insertedCompanion.ok && insertedCompanion.data.entries[0]?.model).toBe('base.model3.json');
    const missing = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'statement', statementId: 'missing' } });
    expect(missing.ok ? null : missing.error.diagnostics?.[0]?.code).toBe('statement-not-found');
    const noPosition = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply' });
    expect(noPosition.ok).toBe(false);
    const stalePage = await read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'statement', statementId: 'late' }, offset: 1 });
    expect(stalePage.ok ? null : stalePage.error.code).toBe('pagination_changed');
  });
  it('rechecks moved and newly inserted candidates against their final position instead of trusting an earlier query', async () => {
    const h = harness();
    const choices = await h.read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'statement', statementId: 'late' } });
    expect(choices.ok && choices.data.entries[0]?.key).toBe('outfitOnly');
    await h.read.readScene({});
    const stale = await h.write.applyAuthoringTransaction({ version: 1, operations: [
      { kind: 'moveSourceItem', statementId: 'late', time: 0 },
      { kind: 'updateStatement', statementId: 'late', patch: { params: { motion: { kind: 'resource', key: 'outfitOnly' } } } },
    ] });
    expect(stale.ok ? null : stale.error.code, JSON.stringify(stale)).toBe('resource_validation_failed');
    expect(h.commits).toBe(0);
    const valid = await h.write.updateStatement({ statementId: 'late', patch: { params: { motion: { kind: 'resource', key: 'outfitOnly' } } } });
    expect(valid.ok, JSON.stringify(valid)).toBe(true);
    expect(h.commits).toBe(1);
    await h.read.readScene({});
    const insertWrong = await h.write.insertStatement({ time: 1, beforeStatementId: 'change', statement: { type: 'characterPerformance', params: { target: 'a', motion: { kind: 'resource', key: 'outfitOnly' } } } });
    expect(insertWrong.ok ? [] : insertWrong.error.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'motion_unavailable' })]));
    const insertValid = await h.write.insertStatement({ time: 1, statement: { type: 'characterPerformance', params: { target: 'a', motion: { kind: 'resource', key: 'outfitOnly' } } } });
    expect(insertValid.ok, JSON.stringify(insertValid)).toBe(true);
    expect(h.commits).toBe(2);
  });

  it('preserves the speaker target and rechecks a companion moved after task recovery', async () => {
    const h = harness();
    const query = await h.read.searchCharacterCapabilities({ characterId: 'a', purpose: 'apply', position: { kind: 'companion', statementId: 'dialogue', companionId: 'gesture' } });
    expect(query.ok && query.data.position).toMatchObject({ characterId: 'a', speakerId: 'a', model: 'outfit.model3.json' });
    await h.read.readScene({});
    const update = await h.write.updateCompanion({ statementId: 'dialogue', companionId: 'gesture', patch: { params: { motion: { kind: 'resource', key: 'outfitOnly' } } } });
    expect(update.ok, JSON.stringify(update)).toBe(true);
    expect(h.document.statements.find(statement => statement.id === 'dialogue')?.companions?.[0]?.params).toMatchObject({ target: '$speaker', motion: { kind: 'resource', key: 'outfitOnly' } });
    const moved = await h.restoredWrite().moveSourceItem({ statementId: 'dialogue', companionId: 'gesture', anchor: 'start', offset: -2 });
    expect(moved.ok ? null : moved.error.code).toBe('resource_validation_failed');
    expect(h.commits).toBe(1);
  });

  it('invalidates insertion pages after same-time source ordering changes even with the same key query', async () => {
    const h = harness();
    const args = { characterId: 'a', purpose: 'apply' as const, position: { kind: 'insert-statement' as const, time: 1, target: 'a', beforeStatementId: 'late' }, limit: 1 };
    const first = await h.read.searchCharacterCapabilities(args);
    expect(first.ok && first.data.entries[0]?.model).toBe('outfit.model3.json');
    const changeIndex = h.document.statements.findIndex(statement => statement.id === 'change');
    const [change] = h.document.statements.splice(changeIndex, 1);
    h.document.statements.push(change);
    const stale = await h.read.searchCharacterCapabilities({ ...args, offset: 1 });
    expect(stale.ok ? null : stale.error.code).toBe('pagination_changed');
    const fresh = await h.read.searchCharacterCapabilities(args);
    expect(fresh.ok && fresh.data.entries[0]?.model).toBe('base.model3.json');
  });

});
