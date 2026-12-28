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

  it('lists portable resources without reading or sending technical metadata, even for legacy requests', async () => {
    const { tools, files, externalCandidates, reads, resolver } = fixture();
    const motion = JSON.stringify({ Meta: { Duration: 2 }, Curves: [{ Target: 'Parameter', Id: 'ParamAngleX' }] });
    files['idle.motion3.json'] = motion;
    files['wave.motion3.json'] = motion;
    files['external/wave.motion3.json'] = motion;
    externalCandidates.push({ key: { kind: 'live2dMotion', name: 'wave', ownerId: 'external-owner', outfitId: 'external-outfit' }, namespace: 'acting-pack', portablePath: 'external/wave.motion3.json', source: 'explicit' });
    const legacyRequest = { characterId: 'a', includeFileMetadata: true };
    const listed = await tools.searchCharacterCapabilities(legacyRequest);
    expect(listed.ok && listed.data.entries).toContainEqual(expect.objectContaining({
      source: 'externalFile', key: 'acting-pack@external/wave.motion3.json', status: 'discovered', applicationStatus: 'unsupported',
      provenance: [{ namespace: 'acting-pack', ownerId: 'external-owner', outfitId: 'external-outfit' }],
    }));
    const resolved = await resolver.resolve(legacyRequest);
    expect(resolved.ok).toBe(true);
    const injected = resolved.ok ? serializePerformanceCapabilityCatalogForAgent(resolved.value.catalog) : '';
    for (const json of [JSON.stringify(listed), injected]) {
      expect(json).not.toMatch(/metadata|durationSeconds|parameterIds|fadeInSeconds|fadeOutSeconds|ParamAngleX/);
    }
    expect(reads).not.toContain('idle.motion3.json');
    expect(reads).not.toContain('wave.motion3.json');
    expect(reads).not.toContain('external/wave.motion3.json');
    const stale = await tools.searchCharacterCapabilities({ characterId: 'a', text: 'acting-pack@', offset: 1 });
    expect(stale.ok ? null : stale.error.code).toBe('pagination_changed');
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

  it('deduplicates package and native entries, surfaces package provenance, and retains borrowable roles for Agent', async () => {
    const document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION,
      sceneId: 'pkg-agent',
      meta: { title: 'Pkg', characters: [{ id: 'a', name: 'Anon', model: 'base.model3.json' }] },
      statements: [{ id: 'act', time: 0, type: 'characterPerformance', params: { target: 'a', motion: '' } }],
    };
    const modelJson = JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'm.moc3',
        Textures: [],
        Motions: {
          'mygo/anon/wave': [{ File: 'wave.motion3.json' }],
          'native_extra': [{ File: 'extra.motion3.json' }],
        },
      },
    });
    const fakePackages = {
      createReadSession: async () => ({
        state: { schemaVersion: 1 as const, packages: [], modelOwners: { 'base.model3.json': 'mygo/anon' } },
        manifests: [{ manifestSchemaVersion: 2 as const, template: { id: 'daily', name: '日常动作包', version: '1.0.0' }, performanceResources: { schemaVersion: 1 as const, entries: [] } }],
        diagnostics: [],
        models: new Map(),
        projectRoot: '/project',
      }),
      listForModel: async (model: string) => [
        { kind: 'motion' as const, key: 'daily@mygo/anon:wave', sourceKey: 'mygo/anon/wave', model, namespace: 'daily', packageName: '日常动作包', owner: 'mygo/anon', description: '挥手打招呼', runtimeFamily: 'cubism3-plus' as const, parameterIds: ['ParamAngleX'] },
        { kind: 'motion' as const, key: 'wave', sourceKey: 'mygo/anon/wave', model, namespace: 'daily', packageName: '日常动作包', owner: 'mygo/anon', description: '挥手打招呼', runtimeFamily: 'cubism3-plus' as const, parameterIds: ['ParamAngleX'] },
        { kind: 'motion' as const, key: 'daily@mygo/soyo:bow', sourceKey: 'mygo/soyo/bow', model, namespace: 'daily', packageName: '日常动作包', owner: 'mygo/soyo', description: '鞠躬致意', runtimeFamily: 'cubism3-plus' as const, parameterIds: ['ParamAngleX'] },
      ],
      resolve: async () => { throw new Error('unused'); },
    };
    const catalog = new Live2DPerformanceCatalog({ readFile: async path => ({ path, data: modelJson }) }, async ref => ref, undefined, fakePackages);
    const resolver = createProjectAgentPerformanceCatalogResolver({ getSceneSnapshot: () => document, catalog, profileProvider: null });
    const resolved = await resolver.resolve({ characterId: 'a', purpose: 'apply', position: { kind: 'statement', statementId: 'act' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const motions = resolved.value.catalog.characters[0]!.motions;
    // Duplicate qualified/unqualified package keys and raw native key covered by package are deduplicated,
    // while other borrowable role (soyo:bow) and uncovered native_extra remain available.
    expect(motions.map(entry => (typeof entry === 'string' ? entry : entry.key))).toEqual(['daily@mygo/anon:wave', 'daily@mygo/soyo:bow', 'native_extra']);
    expect(motions[0]).toMatchObject({ source: 'package', owner: 'mygo/anon', packageName: '日常动作包', description: '挥手打招呼' });
    expect(motions[1]).toMatchObject({ source: 'package', owner: 'mygo/soyo', packageName: '日常动作包', description: '鞠躬致意' });
    expect(motions[2]).toMatchObject({ source: 'native' });
  });

  it('preserves unrelated characters bare native keys, canonical native prefixes, and character-matched annotations', async () => {
    const document: CurrentSceneDocument = {
      schemaVersion: SCENE_SCHEMA_VERSION,
      sceneId: 'pkg-edge-cases',
      meta: {
        title: 'Edge',
        characters: [
          { id: 'villain', name: 'Villain', model: 'villain.model3.json' },
          { id: 'anon', name: 'Anon', model: 'anon.model3.json' },
        ],
      },
      statements: [
        { id: 'act-villain', time: 0, type: 'characterPerformance', params: { target: 'villain', motion: '' } },
        { id: 'act-anon', time: 1, type: 'characterPerformance', params: { target: 'anon', motion: '' } },
      ],
    };
    const villainModelJson = JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'v.moc3', Textures: [], Motions: { Idle: [{ File: 'idle.motion3.json' }] } },
    });
    const anonModelJson = JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'a.moc3', Textures: [], Motions: { 'mygo/anon/native_idle': [{ File: 'idle.motion3.json' }] } },
    });
    const fakePackages = {
      createReadSession: async () => ({
        state: { schemaVersion: 1 as const, packages: [], modelOwners: { 'anon.model3.json': 'mygo/anon' } },
        manifests: [{ manifestSchemaVersion: 2 as const, template: { id: 'daily', name: '日常动作包', version: '1.0.0' }, performanceResources: { schemaVersion: 1 as const, entries: [] } }],
        diagnostics: [],
        models: new Map(),
        projectRoot: '/project',
      }),
      listForModel: async (model: string) => [
        { kind: 'motion' as const, key: 'daily@Hero:Idle', sourceKey: 'Idle', model, namespace: 'daily', packageName: '日常动作包', owner: 'Hero', description: 'Hero idle', runtimeFamily: 'cubism3-plus' as const, parameterIds: ['ParamAngleX'] },
      ],
      resolve: async () => { throw new Error('unused'); },
    };
    const profileProvider = new StaticPerformanceProfileProvider({
      sources: [{
        priority: 1,
        profile: {
          schemaVersion: 1,
          id: 'p',
          name: 'P',
          characters: [
            { id: 'other', motions: [{ key: 'mygo/anon/native_idle', description: 'Other character note' }], expressions: [] },
            { id: 'anon', motions: [{ key: 'mygo/anon/native_idle', description: 'Anon matched note' }], expressions: [] },
          ],
        },
      }],
    });
    const catalog = new Live2DPerformanceCatalog(
      { readFile: async file => ({ path: file, data: file.includes('villain') ? villainModelJson : anonModelJson }) },
      async ref => ref,
      undefined,
      fakePackages,
    );
    const resolver = createProjectAgentPerformanceCatalogResolver({
      getSceneSnapshot: () => document,
      catalog,
      profileProvider,
    });
    const ports: ProjectAgentReadPorts = {
      overview: { getOverview: () => ({ projectId: 'p', name: 'P', assetRoots: {}, projectVersion: 1, scenes: [] }) },
      files: { listFiles: () => [] }, text: { readText: () => ({ lines: [], binary: false }) },
      textSearch: { searchText: () => [] }, resources: { searchResources: () => [] },
      resourceInspect: { inspectResource: reference => ({ reference, exists: false, scope: 'project', bindable: false }) },
      scene: { getSnapshot: () => ({ document, version: 1 }) }, validation: { validate: () => [] },
    };
    const tools = new ProjectAgentReadTools({ ports, taskState: new ProjectAgentTaskState() });
    tools.setPerformanceCatalogResolver(resolver);

    // 1. Cross-role bare sourceKey ('Idle' owned by Hero) must NOT delete Villain's own native 'Idle'.
    const villainResolved = await resolver.resolve({ characterId: 'villain', purpose: 'apply', position: { kind: 'statement', statementId: 'act-villain' } });
    expect(villainResolved.ok).toBe(true);
    if (!villainResolved.ok) return;
    const villainMotions = villainResolved.value.catalog.characters[0]!.motions;
    expect(villainMotions.map(entry => (typeof entry === 'string' ? entry : entry.key))).toEqual(['daily@Hero:Idle', 'Idle']);

    // 2. Bound model keeps canonical 'mygo/anon/native_idle' (preserving glob search and namespace summaries)
    // and prefers the character-matched annotation over annotations[0] from the omitted native short alias.
    const anonResolved = await resolver.resolve({ characterId: 'anon', purpose: 'apply', position: { kind: 'statement', statementId: 'act-anon' } });
    expect(anonResolved.ok).toBe(true);
    if (!anonResolved.ok) return;
    const anonMotions = anonResolved.value.catalog.characters[0]!.motions;
    expect(anonMotions.map(entry => (typeof entry === 'string' ? entry : entry.key))).toEqual(['daily@Hero:Idle', 'mygo/anon/native_idle']);
    expect(anonMotions[1]).toMatchObject({ key: 'mygo/anon/native_idle', source: 'native', description: 'Anon matched note' });

    const globSearch = await tools.searchCharacterCapabilities({ characterId: 'anon', purpose: 'browse', text: 'mygo/anon/*' });
    expect(globSearch.ok).toBe(true);
    if (globSearch.ok) {
      expect(globSearch.data.entries).toEqual([
        expect.objectContaining({ key: 'mygo/anon/native_idle', source: 'native', description: 'Anon matched note' }),
      ]);
    }
    const anonMotionEntries = anonMotions.map(entry => (typeof entry === 'string' ? { key: entry } : entry));
    const serialized = serializePerformanceCapabilityCatalogForAgent({
      version: 2,
      lookAtTargets: ['anon'],
      reactionTargets: ['anon'],
      diagnostics: [],
      characters: [{
        characterId: 'anon',
        name: 'Anon',
        fieldLevelDegrade: false,
        motions: [
          ...anonMotionEntries,
          ...Array.from({ length: 800 }, (_, i) => ({ key: `mygo/anon/mtn_bulk_motion_${i}`, source: 'native' as const })),
        ],
        expressions: [],
      }],
    });
    expect(JSON.parse(serialized)).toMatchObject({
      truncated: true,
      characters: [{
        characterId: 'anon',
        namespaces: expect.arrayContaining([
          { prefix: 'daily@Hero:', motionCount: 1, expressionCount: 0 },
          { prefix: 'mygo/anon/', motionCount: 801, expressionCount: 0 },
        ]),
      }],
    });
  });

});
