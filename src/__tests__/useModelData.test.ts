/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { useCharacterModelData } from '../ui/timeline/inspector/useModelData';

const host = vi.hoisted(() => ({
  readFile: vi.fn(async (path: string) => {
    if (path !== '/models/hero model.model3.json' && path !== 'C:/models/hero model.model3.json') throw new Error(`Missing ${path}`);
    return { path, data: JSON.stringify({ FileReferences: {
      Motions: { wave: [{ File: 'wave.motion3.json' }] }, Expressions: [{ Name: 'smile', File: 'smile.exp3.json' }],
    } }) };
  }),
}));
vi.mock('../ui/context/AppContext', () => {
  const app = { services: { fileAccess: { readFile: host.readFile } } };
  return { useOptionalApp: () => app };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Inspector local model URLs', () => {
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
      { model, kind: 'motion', key: 'wave' }, { model, kind: 'expression', key: 'smile' },
    ]);
    await act(async () => {
      expect(await result.current.performanceCatalog.select('motion', 'wave')).toMatchObject({ ok: true, value: { kind: 'resource', key: 'wave' } });
      expect(await result.current.performanceCatalog.select('expression', 'smile')).toMatchObject({ ok: true, value: 'smile' });
    });
  });
});
