import { describe, expect, it, vi } from 'vitest';
import { AUTHORING_SCHEMA_VERSION } from '../api/types/authoring';
import { sceneDocumentCodec } from '../services/semantic-scene';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import { Live2DPerformanceCatalog } from '../services/live2d/Live2DPerformanceCatalog';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { StaticPerformanceProfileProvider } from '../services/ai-authoring/performance/PerformanceProfileProvider';
import type { PerformanceProfileSourceV1 } from '../services/ai-authoring/performance/PerformanceProfileTypes';
import { SemanticTimelineAuthoringService } from '../services/timeline-authoring/SemanticTimelineAuthoringService';

const model = (motions = ['sdk/wave'], expressions = ['sdk/wave']) => JSON.stringify({ FileReferences: {
  Motions: Object.fromEntries(motions.map(key => [key, [{ File: 'wave.motion3.json' }]])),
  Expressions: expressions.map(Name => ({ Name, File: 'smile.exp3.json' })),
} });

function document(): CurrentSceneDocument {
  return {
    schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'catalog',
    meta: { title: 'Catalog', characters: [
      { id: 'hero', name: 'ＨＥＲＯ', model: 'default.model3.json' },
      { id: 'other', name: 'Other', model: 'other.model3.json' },
    ] },
    statements: [
      { id: 'before', type: 'characterPerformance', time: 0, params: { target: 'hero', motion: '' } },
      { id: 'change', type: 'characterPresence', time: 1, params: { mode: 'enter', id: 'hero', model: 'outfit.model3.json' } },
      { id: 'after', type: 'characterPerformance', time: 2, params: { target: 'hero', motion: '' } },
    ],
  };
}

function source(description = 'Default wave', priority = 1, templateId = 'base'): PerformanceProfileSourceV1 {
  return { priority, templateId, profile: { schemaVersion: 1, id: 'acting', name: 'Acting', characters: [
    { id: 'legacy', aliases: ['hero'], motions: [{ key: 'sdk/wave', description }, { key: 'ghost', description: 'Never a capability' }], expressions: [{ key: 'sdk/wave', description: 'Default smile' }] },
    { id: 'other', motions: [{ key: 'sdk/wave', description: 'Other wave' }] },
  ] } };
}

function fixture() {
  const files = new Map([
    ['/project/default.model3.json', model(['sdk/wave', 'generic'])],
    ['/project/outfit.model3.json', model(['sdk/wave', 'ghost'])],
    ['/project/other.model3.json', model()],
    ['/project/wave.motion3.json', JSON.stringify({ Meta: { Duration: 2 }, Curves: [] })],
    ['/project/smile.exp3.json', JSON.stringify({ Parameters: [] })],
  ]);
  const readFile = vi.fn(async (path: string) => {
    const data = files.get(path);
    if (data === undefined) throw new Error(`Missing: ${path}`);
    return { path, data };
  });
  const catalog = new Live2DPerformanceCatalog({ readFile }, async reference => `/project/${reference}`);
  const doc = document();
  const provider = new StaticPerformanceProfileProvider({ sources: [source()] });
  const query = (statementId = 'before') => catalog.query({
    context: new PerformanceSceneContext(doc), locator: { kind: 'statement', statementId }, profileProvider: provider,
  });
  return { files, readFile, catalog, doc, provider, query };
}

describe('Live2DPerformanceCatalog', () => {
  it('preserves exact model/kind/key identities and attaches legacy annotations only to matching defaults', async () => {
    const f = fixture();
    const snapshot = await f.catalog.query({ context: new PerformanceSceneContext(f.doc), locator: { kind: 'statement', statementId: 'after' }, profileProvider: f.provider, purpose: 'browse' });
    const wave = snapshot.entries.filter(entry => entry.identity.key === 'sdk/wave' && entry.identity.kind === 'motion');
    expect(wave.map(entry => [entry.identity.model, entry.annotations.map(annotation => annotation.description), entry.status])).toEqual([
      ['default.model3.json', ['Default wave'], 'target-mismatch'],
      ['other.model3.json', ['Other wave'], 'target-mismatch'],
      ['outfit.model3.json', [], 'selectable'],
    ]);
    expect(snapshot.entries.find(entry => entry.identity.kind === 'expression' && entry.identity.model === 'default.model3.json')?.annotations[0]?.description).toBe('Default smile');
    expect(snapshot.diagnostics).toContainEqual(expect.objectContaining({ code: 'profile_motion_unavailable', key: 'ghost', model: 'default.model3.json' }));
    const exact = f.catalog.resolveSelection(snapshot, { kind: 'modelEntry', identity: { model: 'default.model3.json', kind: 'motion', key: 'sdk/wave' } });
    expect(exact).toMatchObject({ ok: false, reason: 'target-mismatch' });
    expect(f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' })).toMatchObject({ ok: true, value: { kind: 'resource', key: 'sdk/wave' }, entry: { annotations: [] } });
  });

  it('keeps unannotated real resources selectable, rejects invented keys, and freezes only owned snapshots', async () => {
    const f = fixture();
    const before = JSON.stringify([f.doc, f.provider.listProfiles(), [...f.files]]);
    const snapshot = await f.query();
    expect(f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: 'generic' })).toMatchObject({ ok: true, value: { kind: 'resource', key: 'generic' } });
    expect(f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: 'ghost' })).toMatchObject({ ok: false, reason: 'resource-not-found' });
    expect(Object.isFrozen(snapshot.entries[0]?.modelSource.declaration)).toBe(true);
    expect(Object.isFrozen(f.doc.meta)).toBe(false);
    expect(JSON.stringify([f.doc, f.provider.listProfiles(), [...f.files]])).toBe(before);
    expect(f.readFile.mock.calls.every(([path]) => path.endsWith('.model3.json'))).toBe(true);
  });

  it('rebinds legacy profiles when the default model changes and changes the revision for scene bindings', async () => {
    const f = fixture();
    const before = await f.query('after');
    f.doc.meta.characters![0].model = 'outfit.model3.json';
    const after = await f.query('after');
    expect(after.revision).not.toBe(before.revision);
    expect(after.entries.find(entry => entry.identity.kind === 'motion' && entry.identity.key === 'sdk/wave')?.annotations[0]?.description).toBe('Default wave');
    f.doc.statements[2].time = 0;
    expect((await f.query('after')).revision).not.toBe(after.revision);
  });

  it('keeps keys that cannot be encoded by scene authoring unsupported without rewriting other SDK keys', async () => {
    const f = fixture();
    f.files.set('/project/default.model3.json', model(['', '  ', ' sdk/wave '], ['']));
    const snapshot = await f.query();
    expect(snapshot.entries.filter(entry => !entry.identity.key.trim()).every(entry => entry.status === 'unsupported')).toBe(true);
    expect(f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: '' })).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: ' sdk/wave ' })).toMatchObject({ ok: true, value: { kind: 'resource', key: ' sdk/wave ' } });
  });

  it('distinguishes no model, empty success, failed reads and invalid targets, retaining binding diagnostics and retrying', async () => {
    const f = fixture();
    delete f.doc.meta.characters![0].model;
    const unconfigured = await f.query();
    expect(unconfigured.status).toBe('unconfigured');
    expect(unconfigured.diagnostics).toContainEqual(expect.objectContaining({ code: 'profile-model-unconfigured' }));
    f.doc.meta.characters![0].model = 'default.model3.json';
    f.files.set('/project/default.model3.json', '{broken');
    const failed = await f.query();
    expect(failed.status).toBe('failed');
    expect(failed.reads[0]?.diagnostics[0]?.stage).toBe('parse');
    expect(failed.diagnostics).toContainEqual(expect.objectContaining({ code: 'profile-model-failed' }));
    expect(f.catalog.resolveSelection(failed, { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' })).toMatchObject({ ok: false, reason: 'failed' });
    // Failure of a default model never removes the outfit's real capabilities.
    expect((await f.query('after')).status).toBe('ready');
    f.files.set('/project/default.model3.json', model([], []));
    const empty = await f.query();
    expect(empty).toMatchObject({ status: 'ready', entries: [] });
    expect(empty.revision).not.toBe(failed.revision);
    expect((await f.query('deleted')).status).toBe('target-mismatch');
    f.files.set('/project/default.model3.json', model());
    expect(f.catalog.resolveSelection(await f.query(), { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' }).ok).toBe(true);
  });

  it('uses existing profile priority and ambiguity rules and fingerprints actual annotations and template order', async () => {
    const f = fixture();
    const query = (sources: PerformanceProfileSourceV1[], sourceRevision = '') => f.catalog.query({
      context: new PerformanceSceneContext(f.doc), locator: { kind: 'statement', statementId: 'before' },
      profileProvider: new StaticPerformanceProfileProvider({ sources, version: 'constant-host-version' }), sourceRevision,
    });
    const base = source();
    const override = source('Override', 2, 'override');
    const high = await query([base, override], 'base,override');
    expect(high.entries[0]?.annotations[0]).toMatchObject({ description: 'Override', templateId: 'override' });
    expect((await query([base])).entries[0]?.annotations[0]?.description).toBe('Default wave');
    expect((await query([source('Edited', 2, 'override')])).revision).not.toBe(high.revision);
    expect((await query([base, override], 'override,base')).revision).not.toBe(high.revision);
    const ambiguous = await query([base, { ...override, profile: { ...override.profile, id: 'another' } }]);
    expect(ambiguous.diagnostics).toContainEqual(expect.objectContaining({ code: 'ambiguous_identity', characterId: 'hero' }));
    expect(ambiguous.entries[0]?.annotations).toEqual([]);
  });

  it('reads technical metadata on demand and fingerprints file versions and mount resolution', async () => {
    const f = fixture();
    const baseline = await f.query();
    const metadata = await f.catalog.query({ context: new PerformanceSceneContext(f.doc), locator: { kind: 'statement', statementId: 'before' }, includeFileMetadata: true });
    expect(metadata.entries.find(entry => entry.identity.kind === 'motion')?.declarations[0]?.metadata?.durationSeconds).toBe(2);
    f.files.set('/project/default.model3.json', model(['sdk/wave', 'new']));
    expect((await f.query()).revision).not.toBe(baseline.revision);
    let root = '/project';
    let mtime = 1;
    const catalog = new Live2DPerformanceCatalog({ readFile: async path => ({ path, data: model() }), stat: async () => ({ isFile: true, isDirectory: false, isSymbolicLink: false, sizeBytes: 200, mtimeMs: mtime }) }, async reference => `${root}/${reference}`);
    const input = { context: new PerformanceSceneContext(f.doc), locator: { kind: 'statement' as const, statementId: 'before' } };
    const mounted = await catalog.query(input);
    root = '/other-root';
    const rebound = await catalog.query(input);
    expect(rebound.revision).not.toBe(mounted.revision);
    mtime++;
    expect((await catalog.query(input)).revision).not.toBe(rebound.revision);
  });

  it('keeps unsupported composition members out of writes and preserves the SDK key through semantic authoring and saving', async () => {
    const f = fixture();
    f.doc.meta.characters![0].model = 'hero.wmdl';
    f.files.set('/project/hero.wmdl', JSON.stringify({ modelRelativePath: 'default.model3.json', subModels: [{ modelRelativePath: 'other.model3.json' }, { modelRelativePath: 'default.model3.json' }] }));
    const snapshot = await f.query();
    const sub = snapshot.entries.find(entry => entry.identity.model === 'other.model3.json')!;
    expect(f.catalog.resolveSelection(snapshot, { kind: 'modelEntry', identity: sub.identity })).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(f.catalog.resolveSelection(snapshot, { kind: 'externalFile', file: 'wave.motion3.json' })).toMatchObject({ ok: false, reason: 'unsupported' });
    const motion = f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' });
    const expression = f.catalog.resolveSelection(snapshot, { kind: 'saved', resourceKind: 'expression', key: 'sdk/wave' });
    if (!motion.ok || motion.kind !== 'motion' || !expression.ok || expression.kind !== 'expression') throw new Error('Expected writable selections');
    const authoring = new SemanticTimelineAuthoringService();
    const authored = authoring.author(f.doc, { version: AUTHORING_SCHEMA_VERSION, correlationId: 'catalog-pick', origin: 'timeline-editor', kind: 'update-statement', statementId: 'before', patch: { params: { target: 'hero', motion: motion.value, expression: expression.value } } });
    const saved = sceneDocumentCodec.parseAndValidate(JSON.parse(JSON.stringify(authored.document)));
    expect(saved.statements[0].params).toMatchObject({ motion: { kind: 'resource', key: 'sdk/wave' }, expression: 'sdk/wave' });
  });

  it('uses the scene-wide binding revision only for new catalog bases during validation', async () => {
    const { doc, catalog } = fixture();
    for (let index = 0; index < 100; index++) {
      doc.statements.push({
        id: `action-${index}`, type: 'characterPerformance', time: 2 + index,
        params: { target: 'hero', motion: { kind: 'resource', key: 'sdk/wave' } },
      });
    }
    const context = new PerformanceSceneContext(doc);
    const revision = context.bindingRevision;
    const readRevision = vi.fn(() => revision);
    Object.defineProperty(context, 'bindingRevision', { get: readRevision });
    const session = catalog.createReadSession();
    for (const event of context.events) {
      if (event.source.type !== 'characterPerformance') continue;
      await session.query({ context, locator: event.locator, purpose: 'apply' });
    }
    expect(readRevision).toHaveBeenCalledTimes(2);
  });

  it('reuses apply snapshots within a read session while keeping per-locator positions, revisions and deep immutability', async () => {
    const f = fixture();
    f.doc.statements.push(
      { id: 'before-2', type: 'characterPerformance', time: 0.5, params: { target: 'hero', motion: '' } },
    );
    const context = new PerformanceSceneContext(f.doc);
    const coldFirst = await f.catalog.query({ context, locator: { kind: 'statement', statementId: 'before' }, purpose: 'apply' });
    const coldSecond = await f.catalog.query({ context, locator: { kind: 'statement', statementId: 'before-2' }, purpose: 'apply' });
    f.readFile.mockClear();

    const session = f.catalog.createReadSession();
    const first = await session.query({ context, locator: { kind: 'statement', statementId: 'before' }, purpose: 'apply' });
    const second = await session.query({ context, locator: { kind: 'statement', statementId: 'before-2' }, purpose: 'apply' });
    const afterSwitch = await session.query({ context, locator: { kind: 'statement', statementId: 'after' }, purpose: 'apply' });

    expect(f.readFile.mock.calls.map(([path]) => path)).toEqual([
      '/project/default.model3.json',
      '/project/outfit.model3.json',
    ]);
    expect(first.revision).toBe(coldFirst.revision);
    expect(second.revision).toBe(coldSecond.revision);
    expect(second.revision).not.toBe(first.revision);
    expect(first.position).toMatchObject({ ok: true, value: { time: 0, model: 'default.model3.json' } });
    expect(second.position).toMatchObject({ ok: true, value: { time: 0.5, model: 'default.model3.json' } });
    expect(afterSwitch.position).toMatchObject({ ok: true, value: { time: 2, model: 'outfit.model3.json' } });
    expect(Object.isFrozen(second)).toBe(true);
    expect(Object.isFrozen(second.entries[0]?.modelSource.declaration)).toBe(true);
    expect(Object.isFrozen(f.doc.meta)).toBe(false);
    expect(session.resolveSelection(second, { kind: 'saved', resourceKind: 'motion', key: 'sdk/wave' })).toMatchObject({ ok: true });
    expect(session.resolveSelection(second, { kind: 'saved', resourceKind: 'motion', key: 'ghost' })).toMatchObject({ ok: false, reason: 'resource-not-found' });
  });
});
