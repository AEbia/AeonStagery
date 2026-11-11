import { describe, expect, it } from 'vitest';
import { Live2DPerformanceSourceReader } from '../services/live2d/Live2DPerformanceSourceReader';

function files(initial: Record<string, unknown>) {
  const contents = new Map(Object.entries(initial).map(([path, value]) => [path, JSON.stringify(value)]));
  const reads: string[] = [];
  return {
    contents,
    reads,
    fileAccess: {
      async readFile(path: string) {
        reads.push(path);
        const data = contents.get(path);
        if (data === undefined) throw new Error(`Missing file: ${path}`);
        return { data, path };
      },
    },
  };
}

describe('Live2DPerformanceSourceReader', () => {
  it('reads both SDK formats without a stage, retaining group declarations and opaque keys', async () => {
    const fixture = files({
      '/project/figure/old/model.json': {
        model: 'hero.moc',
        motions: { 'mygo/hero/wave': [
          { file: '../../shared/wave.mtn', fade_in: 200, fade_out: 400, sound: 'hello.wav' },
          { file: 'other.mtn', fade_in: 0 },
        ] },
        expressions: { 'mygo/hero/wave': { file: 'smile.exp.json', extension: 'retained' } },
      },
      '/project/figure/new/model.model3.json': {
        FileReferences: {
          Moc: 'hero.moc3',
          Motions: { 'mygo/hero/wave': [{ File: '../../shared/wave.mtn', FadeInTime: 0.8, Sound: 'new.wav' }] },
          Expressions: [{ Name: 'smile', File: 'smile.exp3.json' }],
        },
      },
    });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);

    const old = await reader.read('figure/old/model.json');
    expect(old.status).toBe('ready');
    expect(old.entries.map(entry => entry.identity)).toEqual([
      { model: 'figure/old/model.json', kind: 'motion', key: 'mygo/hero/wave' },
      { model: 'figure/old/model.json', kind: 'expression', key: 'mygo/hero/wave' },
    ]);
    expect(old.entries[0].declarations).toMatchObject([
      {
        source: { kind: 'model', model: 'figure/old/model.json', pointer: '/motions/mygo~1hero~1wave/0' },
        file: { path: '../../shared/wave.mtn', reference: 'shared/wave.mtn' },
        sound: { path: 'hello.wav', reference: 'figure/old/hello.wav' },
        fadeInSeconds: 0.2,
        fadeOutSeconds: 0.4,
      },
      { file: { path: 'other.mtn' }, fadeInSeconds: 0 },
    ]);
    expect(old.entries[1].declarations[0].raw.extension).toBe('retained');
    expect(old.models[0].runtimeFamily).toBe('cubism2');

    const modern = await reader.read('figure/new/model.model3.json');
    expect(modern.status).toBe('ready');
    expect(modern.models[0].runtimeFamily).toBe('cubism3-plus');
    expect(modern.entries[0]).toMatchObject({
      identity: { model: 'figure/new/model.model3.json', kind: 'motion', key: 'mygo/hero/wave' },
      declarations: [{ fadeInSeconds: 0.8, sound: { reference: 'figure/new/new.wav' } }],
    });
    expect(modern.entries[1]).toMatchObject({ identity: { kind: 'expression', key: 'smile' } });
    // Listing is independent of all referenced files, including unreadable motions.
    expect(fixture.reads).toEqual(['/project/figure/old/model.json', '/project/figure/new/model.model3.json']);
  });

  it('reads cold nested compositions and preserves different model bindings to the same key and physical file', async () => {
    const fixture = files({
      '/library/actor/actor.wmdl': { modelRelativePath: 'main/model.json', subModels: [{ modelRelativePath: 'parts.wmdl', offsetX: 32 }] },
      '/library/actor/main/model.json': { model: 'main.moc', motions: { wave: [{ file: '../../shared/wave.mtn', fade_in: 100 }] } },
      '/library/actor/parts.wmdl': { modelRelativePath: 'face/model.json', subModels: [{ modelRelativePath: 'alias/model.json' }] },
      '/library/shared-model.json': { model: 'face.moc', motions: { wave: [{ file: '../../shared/wave.mtn', fade_in: 900 }] } },
    });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => {
      if (reference.endsWith('face/model.json') || reference.endsWith('alias/model.json')) return '/library/shared-model.json';
      return reference.replace('@mount/actors/', '/library/');
    });

    const result = await reader.read('@mount/actors/actor/actor.wmdl');

    expect(result.status).toBe('ready');
    expect(result.entries.map(entry => entry.identity)).toEqual([
      { model: '@mount/actors/actor/main/model.json', kind: 'motion', key: 'wave' },
      { model: '@mount/actors/actor/face/model.json', kind: 'motion', key: 'wave' },
      { model: '@mount/actors/actor/alias/model.json', kind: 'motion', key: 'wave' },
    ]);
    expect(result.entries[0].declarations[0]).toMatchObject({
      file: { reference: '@mount/actors/shared/wave.mtn' }, fadeInSeconds: 0.1,
    });
    expect(result.entries[1].declarations[0].fadeInSeconds).toBe(0.9);
    expect(result.entries[2].modelSource).toMatchObject({
      resolvedPath: '/library/shared-model.json',
      composition: [
        { model: '@mount/actors/actor/actor.wmdl', slot: 'subModels', index: 0 },
        { model: '@mount/actors/actor/parts.wmdl', slot: 'subModels', index: 0 },
      ],
    });
    expect(result.models.filter(model => model.runtimeFamily === 'wmdl')).toHaveLength(2);
    expect(result.models[0].declaration.subModels).toEqual([{ modelRelativePath: 'parts.wmdl', offsetX: 32 }]);
    expect(result.entries[2].modelSource.composition[1].declaredPath).toBe('alias/model.json');
  });

  it('reads file metadata only on request and keeps file fades separate from model fades', async () => {
    const fixture = files({
      '/project/figure/model.model3.json': { FileReferences: {
        Moc: 'hero.moc3',
        Motions: { wave: [{ File: 'wave.motion3.json', FadeInTime: 0.2 }] },
      } },
      '/project/figure/wave.motion3.json': {
        Meta: { Duration: 2, FadeInTime: 0.8, FadeOutTime: 0.6 },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleX' }, { Target: 'PartOpacity', Id: 'PartArm' }],
      },
    });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);

    const listing = await reader.read('figure/model.model3.json');
    expect(listing.entries[0].declarations[0].metadata).toBeUndefined();
    expect(fixture.reads).toEqual(['/project/figure/model.model3.json']);
    const detailed = await reader.read('figure/model.model3.json', { includeFileMetadata: true });
    expect(detailed.status).toBe('ready');
    expect(detailed.entries[0].declarations[0]).toMatchObject({
      source: { kind: 'model', model: 'figure/model.model3.json' },
      fadeInSeconds: 0.2,
      metadata: {
        source: { kind: 'file', reference: 'figure/wave.motion3.json', resolvedPath: '/project/figure/wave.motion3.json' },
        format: 'cubism3-motion', durationSeconds: 2, parameterIds: ['ParamAngleX'], fadeInSeconds: 0.8, fadeOutSeconds: 0.6,
      },
    });
  });

  it('distinguishes unconfigured, empty, failed and repaired resources', async () => {
    const fixture = files({ '/project/empty.model3.json': { FileReferences: { Moc: 'empty.moc3' } } });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);
    expect(await reader.read(undefined)).toMatchObject({ status: 'unconfigured', model: null, entries: [], diagnostics: [] });
    expect(await reader.read('empty.model3.json')).toMatchObject({ status: 'ready', entries: [], diagnostics: [] });
    const missing = await reader.read('hero.model3.json');
    expect(missing).toMatchObject({ status: 'failed', diagnostics: [{
      stage: 'read', model: 'hero.model3.json', resolvedPath: '/project/hero.model3.json', message: 'Missing file: /project/hero.model3.json',
    }] });
    fixture.contents.set('/project/hero.model3.json', 'broken JSON');
    expect(await reader.read('hero.model3.json')).toMatchObject({ status: 'failed', diagnostics: [{ stage: 'parse' }] });
    fixture.contents.set('/project/hero.model3.json', '{"FileReferences":{"Moc":"hero.moc3","Motions":{"wave":[]}}}');
    expect(await reader.read('hero.model3.json')).toMatchObject({ status: 'ready', entries: [{ identity: { key: 'wave' } }], diagnostics: [] });
  });

  it('reports a broken composition member without presenting a partial list as success, then retries it', async () => {
    const fixture = files({
      '/project/actor.wmdl': { modelRelativePath: 'main/model.json', subModels: [{ modelRelativePath: 'face/model.json' }] },
      '/project/main/model.json': { motions: { idle: [] } },
    });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);
    expect(await reader.read('actor.wmdl')).toMatchObject({
      status: 'failed', entries: [{ identity: { model: 'main/model.json', key: 'idle' } }],
      diagnostics: [{ model: 'face/model.json', stage: 'read', composition: [{ model: 'actor.wmdl', slot: 'subModels', index: 0 }] }],
    });
    fixture.contents.set('/project/face/model.json', '{"expressions":[{"name":"smile"}]}');
    expect(await reader.read('actor.wmdl')).toMatchObject({ status: 'ready', entries: [
      { identity: { model: 'main/model.json', key: 'idle' } },
      { identity: { model: 'face/model.json', key: 'smile' } },
    ], diagnostics: [] });
  });

  it('re-resolves stable references when projects or mounts change, and exposes resolution failures', async () => {
    const fixture = files({
      '/first/model.json': { motions: { idle: [] } },
      '/second/model.json': { motions: { wave: [] } },
    });
    let root: string | null = '/first';
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async () => {
      if (!root) throw new Error('Mount actors is offline');
      return `${root}/model.json`;
    });
    const model = '@mount/actors/model.json';
    expect(await reader.read(model)).toMatchObject({ status: 'ready', entries: [{ identity: { model, key: 'idle' } }] });
    root = '/second';
    expect(await reader.read(model)).toMatchObject({ status: 'ready', entries: [{ identity: { model, key: 'wave' } }] });
    root = null;
    expect(await reader.read(model)).toMatchObject({ status: 'failed', diagnostics: [{ stage: 'resolve', model, message: 'Mount actors is offline' }] });
    root = '/first';
    fixture.contents.set('/first/model.json', '{"motions":{"updated":[]}}');
    expect(await reader.read(model)).toMatchObject({ status: 'ready', entries: [{ identity: { model, key: 'updated' } }] });
  });

  it.each([
    ['model.json', '[]', 'parse'],
    ['model.json', '{"motions":[]}', 'declaration'],
    ['model.json', '{"expressions":[{}]}', 'declaration'],
    ['actor.wmdl', '{"subModels":[]}', 'declaration'],
    ['actor.wmdl', '{"modelRelativePath":"actor.wmdl"}', 'resolve'],
  ])('diagnoses malformed or cyclic input at %s: %s', async (model, text, stage) => {
    const fixture = files({});
    fixture.contents.set(`/project/${model}`, text);
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);
    expect(await reader.read(model)).toMatchObject({ status: 'failed', diagnostics: [{ stage }] });
  });

  it('keeps metadata failures traceable and retryable without losing model declarations', async () => {
    const fixture = files({ '/project/model.json': { motions: { wave: [{ file: 'wave.mtn' }] } } });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);
    expect(await reader.read('model.json', { includeFileMetadata: true })).toMatchObject({
      status: 'failed', entries: [{ identity: { key: 'wave' }, declarations: [{ file: { reference: 'wave.mtn' } }] }],
      diagnostics: [{ stage: 'metadata', resource: { model: 'model.json', kind: 'motion', key: 'wave' }, reference: 'wave.mtn' }],
    });
    fixture.contents.set('/project/wave.mtn', '$fps=30\n$fadein=500\nPARAM_ARM=0,1,2\nVISIBLE:body=1,1,1\n');
    expect(await reader.read('model.json', { includeFileMetadata: true })).toMatchObject({
      status: 'ready', entries: [{ declarations: [{ metadata: {
        format: 'cubism2-motion', durationSeconds: 0.1, parameterIds: ['PARAM_ARM'], fadeInSeconds: 0.5,
      } }] }], diagnostics: [],
    });
  });

  it.each([
    {
      model: { expressions: [{ name: 'smile', file: 'smile.json', fade_in: 100 }] },
      expression: { params: [{ id: 'PARAM_SMILE', val: 1 }], fade_in: 400, fade_out: 200 },
      format: 'cubism2-expression', parameterIds: ['PARAM_SMILE'],
    },
    {
      model: { FileReferences: { Moc: 'hero.moc3', Expressions: [{ Name: 'smile', File: 'smile.json', FadeInTime: 0.1 }] } },
      expression: { Type: 'Live2D Expression', Parameters: [{ Id: 'ParamSmile', Value: 1 }], FadeInTime: 0.4, FadeOutTime: 0.2 },
      format: 'cubism3-expression', parameterIds: ['ParamSmile'],
    },
    ...[undefined, null].flatMap(parameters => [
      {
        model: { expressions: [{ name: 'smile', file: 'smile.json', fade_in: 100 }] },
        expression: { params: parameters, fade_in: 400, fade_out: 200 },
        format: 'cubism2-expression', parameterIds: [],
      },
      {
        model: { FileReferences: { Moc: 'hero.moc3', Expressions: [{ Name: 'smile', File: 'smile.json', FadeInTime: 0.1 }] } },
        expression: { Type: 'Live2D Expression', Parameters: parameters, FadeInTime: 0.4, FadeOutTime: 0.2 },
        format: 'cubism3-expression', parameterIds: [],
      },
    ]),
  ])('retains expression declaration and file provenance for $format', async ({ model, expression, format, parameterIds }) => {
    const fixture = files({ '/project/model.json': model, '/project/smile.json': expression });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);
    expect(await reader.read('model.json', { includeFileMetadata: true })).toMatchObject({
      status: 'ready', entries: [{ identity: { kind: 'expression', key: 'smile' }, declarations: [{
        source: { kind: 'model', model: 'model.json' }, fadeInSeconds: 0.1,
        metadata: { source: { kind: 'file', reference: 'smile.json' }, format, parameterIds, fadeInSeconds: 0.4, fadeOutSeconds: 0.2 },
      }] }],
    });
  });

  it.each([{}, 1, 'invalid'])('diagnoses a non-array expression parameter list: %j', async parameters => {
    const fixture = files({
      '/project/model.json': { FileReferences: { Moc: 'hero.moc3', Expressions: [{ Name: 'default', File: 'default.exp3.json' }] } },
      '/project/default.exp3.json': { Type: 'Live2D Expression', Parameters: parameters },
    });
    const reader = new Live2DPerformanceSourceReader(fixture.fileAccess, async reference => `/project/${reference}`);
    expect(await reader.read('model.json', { includeFileMetadata: true })).toMatchObject({
      status: 'failed', diagnostics: [{ stage: 'metadata', resource: { kind: 'expression', key: 'default' } }],
    });
  });
});
