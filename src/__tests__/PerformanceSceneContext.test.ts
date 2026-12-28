import { describe, expect, it } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument, type SceneStatement } from '../api/types/semantic-scene';
import { PerformanceSceneContext, type PerformanceSceneLocator } from '../services/live2d/PerformanceSceneContext';
import { sceneStatementCompiler } from '../services/semantic-scene';

const motion = (id: string, time = 4): SceneStatement => ({
  id, time, type: 'characterPerformance', params: { target: 'alice', motion: { kind: 'resource', key: 'wave' } },
});
const entrance = (id: string, time: number, model?: string): SceneStatement => ({
  id, time, type: 'characterPresence', params: { id: 'alice', mode: 'enter', model, variant: 'summer' },
});
function scene(statements: SceneStatement[]): CurrentSceneDocument {
  return {
    schemaVersion: SCENE_SCHEMA_VERSION, sceneId: 'context',
    meta: { title: 'Context', characters: [
      { id: 'alice', name: 'Alice', model: 'default.model3.json', variants: [{ name: 'summer', model: 'summer.model3.json' }] },
      { id: 'bob', name: 'Bob' },
    ] }, statements,
  };
}
function resolved(context: PerformanceSceneContext, locator: PerformanceSceneLocator) {
  const result = context.resolve(locator);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}
const at = (statementId: string): PerformanceSceneLocator => ({ kind: 'statement', statementId });
const companionAt = (companionId: string): PerformanceSceneLocator => ({ kind: 'companion', statementId: 'line', companionId });

describe('canonical performance scene context', () => {
  it('keeps parents, companions and entrances in compiler order at the same time', () => {
    const document = scene([
      motion('before'),
      { id: 'line', time: 4, type: 'dialogue',
        params: { speakerId: 'alice', text: 'Hello', durationSeconds: 2 }, companions: [
          { id: 'before-change', anchor: 'start', offset: 0, type: 'characterPerformance', params: { target: '$speaker', motion: '' } },
          { id: 'end-anchored', anchor: 'end', offset: -2, type: 'characterPerformance', params: { target: '$speaker', motion: { kind: 'resource', key: 'wave' } } },
        ] },
      entrance('switch', 4, 'explicit.model3.json'),
      { id: 'line-after', time: 4, type: 'dialogue', params: { speakerId: 'alice', text: 'After', durationSeconds: 2 }, companions: [
        { id: 'after-change', anchor: 'start', offset: 0, type: 'characterPerformance', params: { target: '$speaker', motion: { kind: 'resource', key: 'wave' } } },
      ] }, motion('after'),
    ]);
    const context = new PerformanceSceneContext(document);
    expect([at('before'), at('line'), companionAt('before-change'), companionAt('end-anchored'),
      { kind: 'companion', statementId: 'line-after', companionId: 'after-change' } as const, at('after')]
      .map((locator) => resolved(context, locator).model)).toEqual([
      'default.model3.json', 'default.model3.json', 'default.model3.json',
      'default.model3.json', 'explicit.model3.json', 'explicit.model3.json',
    ]);
    expect(resolved(context, companionAt('end-anchored'))).toMatchObject({ time: 4, characterId: 'alice', speakerId: 'alice' });
    expect(sceneStatementCompiler.compile(document).actions
      .filter((action) => action.time === 4)
      .map((action) => [action.source.statementId, action.source.companionId])).toEqual([
      ['before', undefined], ['line', undefined], ['line', 'end-anchored'], ['switch', undefined],
      ['line-after', undefined], ['line-after', 'after-change'], ['after', undefined],
    ]);
  });

  it('resolves proposed statement slots on each side of a same-time change', () => {
    const context = new PerformanceSceneContext(scene([motion('before'), entrance('switch', 4, 'explicit.model3.json'), motion('after')]));
    const insert = (statementIndex: number, time = 4): PerformanceSceneLocator => ({ kind: 'insert-statement', statementIndex, time, target: 'alice' });
    expect([insert(0), insert(1), insert(2), insert(3), insert(3, 3)]
      .map((locator) => resolved(context, locator).model)).toEqual([
      'default.model3.json', 'default.model3.json', 'explicit.model3.json', 'explicit.model3.json', 'default.model3.json',
    ]);
  });

  it('retains anchor, offset, speaker and insertion order for proposed companions', () => {
    const document = scene([
      { id: 'line', time: 2, type: 'dialogue', params: { speakerId: 'alice', text: 'Hello', durationSeconds: 3 }, companions: [
        { id: 'existing', anchor: 'end', offset: 1, type: 'characterPerformance', params: { target: '$speaker', motion: '' } },
      ] },
      entrance('switch', 5, 'explicit.model3.json'), entrance('same-time-switch', 6, 'later.model3.json'),
    ]);
    const context = new PerformanceSceneContext(document);
    const insert = (companionIndex: number, offset = 1): PerformanceSceneLocator => ({
      kind: 'insert-companion', statementId: 'line', companionIndex, anchor: 'end', offset, target: '$speaker',
    });
    expect(resolved(context, insert(0))).toMatchObject({ time: 6, characterId: 'alice', model: 'explicit.model3.json', companionOrder: 0.5 });
    expect(resolved(context, insert(1))).toMatchObject({ time: 6, model: 'explicit.model3.json', companionOrder: 1.5 });
    expect(resolved(context, { kind: 'insert-statement', statementIndex: 3, time: 6, target: 'alice' }).model).toBe('later.model3.json');
    expect(resolved(context, insert(1, -4))).toMatchObject({ time: 1, model: 'default.model3.json' });
    document.statements[0].params = { speakerId: 'bob', text: 'Hello', durationSeconds: 3 };
    expect(resolved(new PerformanceSceneContext(document), insert(1))).toMatchObject({ characterId: 'bob', model: undefined });
  });

  it('reprojects moved actions, adjusted companions, reordered rows and new outfit points from source alone', () => {
    const document = scene([
      motion('move', 2), entrance('switch', 4, 'explicit.model3.json'),
      { id: 'line', time: 1, type: 'dialogue', params: { speakerId: 'alice', text: 'Hello', durationSeconds: 2 }, companions: [
        { id: 'attached', anchor: 'end', offset: 0, type: 'characterPerformance', params: { target: '$speaker', motion: '' } },
      ] },
    ]);
    const read = () => {
      const context = new PerformanceSceneContext(document);
      return [resolved(context, at('move')).model, resolved(context, companionAt('attached')).model];
    };
    expect(read()).toEqual(['default.model3.json', 'default.model3.json']);
    document.statements[0].time = 5;
    document.statements[2].companions![0].offset = 2;
    expect(read()).toEqual(['explicit.model3.json', 'explicit.model3.json']);
    document.statements.unshift(entrance('new-switch', 5, 'new.model3.json'));
    expect(read()).toEqual(['new.model3.json', 'new.model3.json']);
    document.statements.push(document.statements.shift()!);
    expect(read()).toEqual(['explicit.model3.json', 'explicit.model3.json']);
  });

  it('uses only explicit entrance models or defaults, including a return from an explicit model', () => {
    const document = scene([entrance('explicit', 1, 'explicit.model3.json'), entrance('variant-only', 3), motion('after')]);
    const context = new PerformanceSceneContext(document);
    expect(resolved(context, at('explicit')).model).toBe('explicit.model3.json');
    expect(resolved(context, at('variant-only')).model).toBe('default.model3.json');
    expect(resolved(context, at('after')).model).toBe('default.model3.json');
    expect(resolved(context, { kind: 'insert-statement', statementIndex: 3, time: 4, target: 'bob' }).model).toBeUndefined();
  });

  it('reports missing source and incomplete insertion context without guessing', () => {
    const context = new PerformanceSceneContext(scene([
      motion('performance'),
      { id: 'line', time: 1, type: 'dialogue', params: { text: 'Narration', durationSeconds: 2 }, companions: [
        { id: 'unbound', anchor: 'start', offset: 0, type: 'characterPerformance', params: { target: '$speaker' } },
        { id: 'negative', anchor: 'start', offset: -2, type: 'characterPerformance', params: { target: 'alice' } },
      ] },
    ]));
    const cases: Array<[PerformanceSceneLocator, string]> = [
      [at('missing'), 'statement-not-found'], [companionAt('missing'), 'companion-not-found'],
      [companionAt('unbound'), 'missing-speaker'], [companionAt('negative'), 'invalid-time'],
      [{ kind: 'companion', statementId: 'performance', companionId: 'missing' }, 'parent-not-dialogue'],
      [{ kind: 'insert-statement', statementIndex: -1, time: 0, target: 'alice' }, 'invalid-insertion-index'],
      [{ kind: 'insert-statement', statementIndex: 3, time: 0, target: 'alice' }, 'invalid-insertion-index'],
      [{ kind: 'insert-statement', statementIndex: 0.5, time: 0, target: 'alice' }, 'invalid-insertion-index'],
      [{ kind: 'insert-statement', statementIndex: 0, time: NaN, target: 'alice' }, 'invalid-time'],
      [{ kind: 'insert-statement', statementIndex: 0, time: 0, target: 'missing' }, 'unknown-character'],
      [{ kind: 'insert-statement', statementIndex: 0, time: 0, target: '' }, 'missing-target'],
      [{ kind: 'insert-statement', statementIndex: 0, time: 0, target: '$speaker' }, 'missing-speaker'],
      [{ kind: 'insert-companion', statementId: 'line', companionIndex: 3, anchor: 'start', offset: 0, target: 'alice' }, 'invalid-insertion-index'],
    ];
    for (const [locator, reason] of cases) expect(context.resolve(locator)).toEqual({ ok: false, reason });
  });
});
