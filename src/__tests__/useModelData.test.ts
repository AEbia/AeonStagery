/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { clearPerformanceCatalogCache, useCharacterModelData } from '../ui/timeline/inspector/useModelData';
import { buildPerformanceResourcePatch, buildResourceMotionValue } from '../ui/timeline/inspector/Live2DResourceSelect';

const host = vi.hoisted(() => ({
  mtimeMs: 1000,
  sizeBytes: 256,
  withStat: false,
  readFile: vi.fn(async (path: string) => {
    if (path !== '/models/hero model.model3.json' && path !== 'C:/models/hero model.model3.json') throw new Error(`Missing ${path}`);
    return { path, data: JSON.stringify({ FileReferences: {
      Motions: { wave: [{ File: 'wave.motion3.json' }], nod: [{ File: 'nod.motion3.json' }] },
      Expressions: [{ Name: 'smile', File: 'smile.exp3.json' }],
    } }) };
  }),
  stat: vi.fn(async (_path: string) => ({ mtimeMs: host.mtimeMs, sizeBytes: host.sizeBytes })),
}));
vi.mock('../ui/context/AppContext', () => {
  const appWithoutStat = { services: { fileAccess: { readFile: host.readFile } } };
  const appWithStat = { services: { fileAccess: { readFile: host.readFile, stat: host.stat } } };
  return {
    useOptionalApp: () => (host.withStat ? appWithStat : appWithoutStat),
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  clearPerformanceCatalogCache();
  host.mtimeMs = 1000;
  host.sizeBytes = 256;
  host.withStat = false;
});

describe('Inspector local model URLs and shared catalog cache', () => {
  it.each([
    ['asset://localhost//models/hero%20model.model3.json', '/models/hero model.model3.json'],
    ['file:///models/hero%20model.model3.json', '/models/hero model.model3.json'],
    ['asset://localhost/C:/models/hero%20model.model3.json', 'C:/models/hero model.model3.json'],
    ['file:///C:/models/hero%20model.model3.json', 'C:/models/hero model.model3.json'],
  ])('reads %s as a filesystem path while keeping its canonical identity', async (model, path) => {
    const context = new PerformanceSceneContext({ schemaVersion: 5, sceneId: 'local-url',
      meta: { title: 'Local URL', characters: [{ id: 'hero', name: 'Hero', model }] },
      statements: [{ id: 'perform', time: 0, type: 'characterPerformance', params: { target: 'hero', motion: '' } }],
    });
    const { result } = renderHook(() => useCharacterModelData(context, { kind: 'statement', statementId: 'perform' }));
    await waitFor(() => expect(result.current.performanceCatalog.snapshot?.status).toBe('ready'));
    expect(host.readFile).toHaveBeenCalledWith(path);
    expect(result.current.targetModelPath).toBe(model);
    expect(result.current.performanceCatalog.snapshot?.entries.map(entry => entry.identity)).toEqual([
      { model, kind: 'motion', key: 'wave' },
      { model, kind: 'motion', key: 'nod' },
      { model, kind: 'expression', key: 'smile' },
    ]);
    await act(async () => {
      expect(await result.current.performanceCatalog.select('motion', 'wave')).toMatchObject({ ok: true, value: { kind: 'resource', key: 'wave' } });
      expect(await result.current.performanceCatalog.select('expression', 'smile')).toMatchObject({ ok: true, value: 'smile' });
    });
  });

  it('coalesces concurrent mounts for multiple rows sharing the same model into one disk read', async () => {
    const model = 'file:///models/hero%20model.model3.json';
    const context = new PerformanceSceneContext({
      schemaVersion: 5,
      sceneId: 'shared-cache',
      meta: { title: 'Shared Cache', characters: [{ id: 'hero', name: 'Hero', model }] },
      statements: [
        { id: 'p1', time: 0, type: 'characterPerformance', params: { target: 'hero', motion: '' } },
        { id: 'p2', time: 1, type: 'characterPerformance', params: { target: 'hero', motion: '' } },
        { id: 'p3', time: 2, type: 'characterPerformance', params: { target: 'hero', expression: 'smile' } },
      ],
    });
    const { result } = renderHook(() => ({
      first: useCharacterModelData(context, { kind: 'statement', statementId: 'p1' }),
      second: useCharacterModelData(context, { kind: 'statement', statementId: 'p2' }),
      third: useCharacterModelData(context, { kind: 'statement', statementId: 'p3' }),
    }));
    await waitFor(() => {
      expect(result.current.first.performanceCatalog.snapshot?.status).toBe('ready');
      expect(result.current.second.performanceCatalog.snapshot?.status).toBe('ready');
      expect(result.current.third.performanceCatalog.snapshot?.status).toBe('ready');
    });
    expect(host.readFile).toHaveBeenCalledTimes(1);
  });

  it('skips redundant readFile on select when file stat is unchanged and re-reads when mtime changes', async () => {
    host.withStat = true;
    const model = 'file:///models/hero%20model.model3.json';
    const context = new PerformanceSceneContext({
      schemaVersion: 5,
      sceneId: 'stat-cache',
      meta: { title: 'Stat Cache', characters: [{ id: 'hero', name: 'Hero', model }] },
      statements: [{ id: 'p1', time: 0, type: 'characterPerformance', params: { target: 'hero', motion: '' } }],
    });
    const { result } = renderHook(() => useCharacterModelData(context, { kind: 'statement', statementId: 'p1' }));
    await waitFor(() => expect(result.current.performanceCatalog.snapshot?.status).toBe('ready'));
    expect(host.readFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      expect(await result.current.performanceCatalog.select('motion', 'wave')).toMatchObject({ ok: true, value: { kind: 'resource', key: 'wave' } });
    });
    expect(host.readFile).toHaveBeenCalledTimes(1);

    host.mtimeMs = 2000;
    await act(async () => {
      expect(await result.current.performanceCatalog.select('motion', 'nod')).toMatchObject({ ok: true, value: { kind: 'resource', key: 'nod' } });
    });
    expect(host.readFile).toHaveBeenCalledTimes(2);
  });
});

describe('Unified performance resource writeback helpers', () => {
  it('preserves extra fields on resource motions while never spreading strings or custom motions', () => {
    expect(buildResourceMotionValue({ kind: 'resource', key: 'wave', fadeInSeconds: 0.4 }, 'nod')).toEqual({
      kind: 'resource', key: 'nod', fadeInSeconds: 0.4,
    });
    expect(buildResourceMotionValue('legacy_wave', 'nod')).toEqual({ kind: 'resource', key: 'nod' });
    expect(buildResourceMotionValue({ kind: 'custom', durationSeconds: 2, tracks: [] }, 'nod')).toEqual({ kind: 'resource', key: 'nod' });
  });

  it('clears motion and expression consistently across inspector and quick controls', () => {
    expect(buildPerformanceResourcePatch({ target: 'hero', motion: { kind: 'resource', key: 'wave' }, expression: 'smile' }, 'motion', '')).toEqual({
      motion: undefined,
    });
    expect(buildPerformanceResourcePatch({ target: 'hero', motion: { kind: 'resource', key: 'wave' }, expression: 'smile' }, 'motion', '', { keepMotionPlaceholder: true })).toEqual({
      motion: '',
    });
    expect(buildPerformanceResourcePatch({ target: 'hero', motion: { kind: 'resource', key: 'wave' } }, 'motion', '')).toEqual({
      motion: '',
    });
    expect(buildPerformanceResourcePatch({ target: 'hero', expression: 'smile' }, 'expression', '')).toEqual({
      expression: undefined,
      motion: '',
    });
    expect(buildPerformanceResourcePatch({ target: 'hero', motion: { kind: 'resource', key: 'wave' }, expression: 'smile' }, 'expression', '')).toEqual({
      expression: undefined,
    });
  });
});
