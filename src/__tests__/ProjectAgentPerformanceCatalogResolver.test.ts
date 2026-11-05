import { describe, expect, it } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import { discoverExternalPerformanceFiles } from '../services/live2d/ExternalPerformanceFiles';
import type { ResourceCandidate } from '../services/resource-authoring/ResourceAuthoringTypes';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { StaticPerformanceProfileProvider } from '../services/ai-authoring/performance/PerformanceProfileProvider';
import { createProjectAgentPerformanceCatalogResolver } from '../services/project-agent-service/ProjectAgentPerformanceCatalogResolver';
import { serializePerformanceCapabilityCatalogForAgent, MAX_AGENT_CAPABILITY_CATALOG_BYTES } from '../services/project-agent/ProjectAgentPerformanceCatalog';
import { ProjectAgentReadTools } from '../services/project-agent/ProjectAgentReadTools';
import { ProjectAgentTaskState } from '../services/project-agent/ProjectAgentTaskState';
import type { ProjectAgentReadPorts } from '../services/project-agent/ProjectAgentPorts';

function fixture() {
  const document: CurrentSceneDocument = { schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 's', meta: { title: 'S', characters: [
    { id: 'a', name: 'A', model: 'base.model3.json', variants: [{ name: 'outfit', model: 'outfit.model3.json' }] },
    { id: 'b', name: 'B', model: 'outfit.model3.json' },
    { id: 'unconfigured', name: 'U' },
  ] }, statements: [] };
  const files: Record<string, string> = Object.fromEntries(['base', 'outfit'].map(name => [`${name}.model3.json`, JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: [], Motions: { idle: [{ File: 'idle.motion3.json' }], wave: [{ File: 'wave.motion3.json' }] } } })]));
  const externalCandidates: ResourceCandidate[] = [];
  const reads: string[] = [];
  const readFile = async (path: string) => {
    reads.push(path);
    if (!(path in files)) throw new Error(`Missing ${path}`);
    return { data: files[path], path };
  };
  const catalog = new Live2DPerformanceCatalog({ readFile }, async reference => reference, include =>
    discoverExternalPerformanceFiles(externalCandidates, { readFile }, async candidate => candidate.portablePath, include));
  const provider = new StaticPerformanceProfileProvider({ annotations: [{ scope: 'project', document: { schemaVersion: 1, id: 'exact', name: 'Exact', annotations: [{ id: 'outfit-idle', kind: 'motion', resource: { kind: 'modelEntry', model: 'outfit.model3.json', key: 'idle' }, description: 'outfit idle' }] } }], sources: [{ priority: 1, profile: {
    schemaVersion: 1, id: 'p', name: 'P', characters: [
      { id: 'a', motions: [{ key: 'idle', description: 'base idle' }], expressions: [] },
      { id: 'b', motions: [{ key: 'idle', description: 'outfit idle' }], expressions: [] },
    ],
  } }] });
  const resolver = createProjectAgentPerformanceCatalogResolver({ getSceneSnapshot: () => document, catalog, profileProvider: provider });
  const ports: ProjectAgentReadPorts = {
    overview: { getOverview: () => ({ projectId: 'p', name: 'P', assetRoots: {}, projectVersion: 1, scenes: [] }) },
    files: { listFiles: () => [] }, text: { readText: () => ({ lines: [], binary: false }) },
    textSearch: { searchText: () => [] }, resources: { searchResources: () => [] },
    resourceInspect: { inspectResource: reference => ({ reference, exists: false, scope: 'project', bindable: false }) },
    scene: { getSnapshot: () => ({ document, version: 1 }) }, validation: { validate: () => [] },
  };
  const tools = new ProjectAgentReadTools({ ports, taskState: new ProjectAgentTaskState() });
  tools.setPerformanceCatalogResolver(resolver);
  return { document, files, tools, resolver, externalCandidates, reads };
}

describe('Agent shared performance catalog tools', () => {
  it('retains different model descriptions, filters before paging, and rejects changed query/revision continuations', async () => {
    const { tools, files } = fixture();
    const first = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', text: 'idle', limit: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.total).toBe(2);
    expect(first.data.entries).toEqual([expect.objectContaining({ model: 'base.model3.json', key: 'idle', description: 'base idle' })]);
    const second = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', text: 'idle', limit: 1, offset: first.data.nextOffset });
    expect(second.ok && second.data.entries).toEqual([expect.objectContaining({ model: 'outfit.model3.json', key: 'idle', description: 'outfit idle' })]);
    const changedFilter = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', models: ['outfit.model3.json'], text: 'idle', offset: 1 });
    expect(changedFilter.ok ? null : changedFilter.error.code).toBe('pagination_changed');
    const filtered = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', models: ['outfit.model3.json'], text: '*' });
    expect(filtered.ok && filtered.data.entries.map(entry => entry.model)).toEqual(['outfit.model3.json', 'outfit.model3.json']);
    await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', text: 'idle', limit: 1 });
    files['base.model3.json'] += ' ';
    const stale = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', text: 'idle', offset: 1 });
    expect(stale.ok ? null : stale.error.code).toBe('pagination_changed');
  });
  it('exposes unprofiled resources and read failures while bounding the injected catalog', async () => {
    const { tools, files, resolver } = fixture();
    const unprofiled = await tools.searchCharacterCapabilities({ characterId: 'a', text: 'wave' });
    expect(unprofiled.ok && unprofiled.data.entries).toEqual([
      expect.objectContaining({ model: 'base.model3.json', key: 'wave' }),
      expect.objectContaining({ model: 'outfit.model3.json', key: 'wave' }),
    ]);
    files['base.model3.json'] = JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: [], Motions:
      Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`motion${i}`, [{ File: `${i}.motion3.json` }]])) } });
    const resolved = await resolver.resolve();
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      const json = serializePerformanceCapabilityCatalogForAgent(resolved.value.catalog);
      expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(MAX_AGENT_CAPABILITY_CATALOG_BYTES);
      expect(JSON.parse(json)).toMatchObject({ truncated: true, characters: expect.arrayContaining([expect.objectContaining({ models: ['base.model3.json', 'outfit.model3.json'] })]) });
    }
    delete files['base.model3.json'];
    const failed = await tools.searchCharacterCapabilities({ characterId: 'a' });
    expect(failed.ok && failed.data.status).toBe('failed');
    expect(failed.ok && failed.data.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'performance_source_read_failed' })]));
  });

  it('exposes portable external sources and on-demand metadata in production Agent browsing, preserving page query identity', async () => {
    const { tools, files, externalCandidates, reads } = fixture();
    const motion = JSON.stringify({ Meta: { Duration: 2 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX' }] });
    files['idle.motion3.json'] = motion;
    files['wave.motion3.json'] = motion;
    files['external/wave.motion3.json'] = motion;
    externalCandidates.push({ key: { kind: 'live2dMotion', name: 'wave', ownerId: 'external-owner', outfitId: 'external-outfit' }, namespace: 'acting-pack', portablePath: 'external/wave.motion3.json', source: 'explicit' });
    const listed = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', text: 'acting-pack@', limit: 1 });
    expect(listed.ok && listed.data.entries).toEqual([expect.objectContaining({
      source: 'externalFile', key: 'acting-pack@external/wave.motion3.json', status: 'discovered', applicationStatus: 'unsupported',
      provenance: [{ namespace: 'acting-pack', ownerId: 'external-owner', outfitId: 'external-outfit' }],
    })]);
    expect(reads).not.toContain('external/wave.motion3.json');
    const inspected = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', includeFileMetadata: true, text: 'acting-pack@', limit: 1 });
    expect(inspected.ok && inspected.data.entries).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ durationSeconds: 2, parameterIds: ['ParamAngleX'], source: expect.objectContaining({ reference: 'acting-pack@external/wave.motion3.json' }) }) })]);
    expect(reads).toContain('external/wave.motion3.json');
    const stale = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', includeFileMetadata: false, text: 'acting-pack@', offset: 1 });
    expect(stale.ok ? null : stale.error.code).toBe('pagination_changed');
    files['external/wave.motion3.json'] = '{broken';
    const failed = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', includeFileMetadata: true, text: 'acting-pack@' });
    expect(failed.ok && failed.data.entries).toEqual([expect.objectContaining({ source: 'externalFile', status: 'failed', applicationStatus: 'unsupported' })]);
    expect(failed.ok && failed.data.diagnostics).toContainEqual(expect.objectContaining({ code: 'external_performance_read_failed' }));
  });

  it('browses explicit entrance models absent from variants and resolves companion speaker ownership', async () => {
    const { document, files, tools, resolver } = fixture();
    for (const model of ['switch-only', 'companion-only', 'other-role']) files[`${model}.model3.json`] = files['base.model3.json'];
    document.statements.push(
      { id: 'explicit-switch', time: 1, type: 'characterPresence', params: { mode: 'enter', id: 'a', model: 'switch-only.model3.json', durationSeconds: 0 } },
      { id: 'a-dialogue', time: 2, type: 'dialogue', params: { speakerId: 'a', text: 'A', durationSeconds: 1 }, companions: [
        { id: 'a-entrance', anchor: 'start', offset: 0, type: 'characterPresence', params: { mode: 'enter', id: '$speaker', model: 'companion-only.model3.json', durationSeconds: 0 } },
      ] },
      { id: 'b-dialogue', time: 3, type: 'dialogue', params: { speakerId: 'b', text: 'B', durationSeconds: 1 }, companions: [
        { id: 'b-entrance', anchor: 'start', offset: 0, type: 'characterPresence', params: { mode: 'enter', id: '$speaker', model: 'other-role.model3.json', durationSeconds: 0 } },
      ] },
    );
    for (const model of ['switch-only.model3.json', 'companion-only.model3.json']) {
      const result = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', models: [model], text: 'idle' });
      expect(result.ok && result.data.entries).toEqual([expect.objectContaining({ model, key: 'idle' })]);
    }
    const unrelated = await tools.searchCharacterCapabilities({ characterId: 'a', purpose: 'browse', models: ['other-role.model3.json'] });
    expect(unrelated.ok && unrelated.data.entries).toEqual([]);
    const resolved = await resolver.resolve();
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      const injected = JSON.parse(serializePerformanceCapabilityCatalogForAgent(resolved.value.catalog));
      expect(injected.characters.find((character: { characterId: string }) => character.characterId === 'a').motions).toEqual(expect.arrayContaining([
        expect.objectContaining({ model: 'switch-only.model3.json' }), expect.objectContaining({ model: 'companion-only.model3.json' }),
      ]));
    }
  });

});
