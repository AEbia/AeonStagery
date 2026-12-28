/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { clearPerformanceCatalogCache, useCharacterModelData } from '../ui/timeline/inspector/useModelData';
import { Live2DResourceSelect } from '../ui/timeline/inspector/Live2DResourceSelect';
import { resetPerformancePickerPreferences } from '../ui/live2d/PerformanceBrowser';

const host = vi.hoisted(() => ({ count: 1, readFile: vi.fn(async (path: string) => ({ path, data: JSON.stringify({
  FileReferences: {
    Motions: Object.fromEntries(Array.from({ length: host.count }, (_, i) => [i ? `wave${i}` : 'wave', [{ File: 'wave.motion3.json' }]])),
    Expressions: Array.from({ length: host.count }, (_, i) => ({ Name: i ? `smile${i}` : 'smile', File: 'smile.exp3.json' })),
  },
}) })) }));
vi.mock('../ui/context/AppContext', () => {
  const app = { services: {
    fileAccess: { readFile: host.readFile },
    projectResources: { getCurrentProject: () => ({}), resolveForRead: async (path: string) => path },
  } };
  return { useOptionalApp: () => app };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearPerformanceCatalogCache();
  resetPerformancePickerPreferences();
  host.count = 1;
});

it.each((['motion', 'expression'] as const).flatMap(kind =>
  (['search', 'keyboard'] as const).map(method => ({ kind, method })),
))('virtualizes a large $kind catalog and selects its last resource by $method', async ({ kind, method }) => {
  host.count = 1000;
  const context = new PerformanceSceneContext({ schemaVersion: 5, sceneId: 'selector',
    meta: { title: 'Selector', characters: [{ id: 'hero', name: 'Hero', model: '/models/hero.model3.json' }] },
    statements: [{ id: 'perform', time: 0, type: 'characterPerformance', params: { target: 'hero', motion: '' } }],
  });
  const onChange = vi.fn();
  function Picker() {
    const { performanceCatalog, targetModelPath } = useCharacterModelData(context, { kind: 'statement', statementId: 'perform' });
    return <Live2DResourceSelect kind={kind} value="" modelPath={targetModelPath} charId="hero"
      performanceCatalog={performanceCatalog} onChange={onChange} />;
  }
  render(<Picker />);
  await waitFor(() => expect(screen.getByRole('combobox').textContent).not.toContain('加载中'));
  await act(async () => { fireEvent.click(screen.getByRole('combobox')); });
  // Virtualization keeps rendered DOM rows bounded well below 1000 items.
  expect(document.querySelectorAll('[data-resource-row]').length).toBeLessThanOrEqual(40);
  const prefix = kind === 'motion' ? 'wave' : 'smile';
  await screen.findByRole('button', { name: prefix });
  expect(host.readFile).toHaveBeenCalledTimes(2);
  const key = `${prefix}999`;
  const search = screen.getByRole('searchbox');

  if (method === 'search') {
    fireEvent.change(search, { target: { value: key } });
    expect(document.querySelectorAll('[data-resource-row]').length).toBeLessThanOrEqual(10);
    expect(host.readFile).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(search, { key: 'Enter' });
  } else {
    const first = screen.getByRole('button', { name: prefix });
    first.focus();
    fireEvent.keyDown(first, { key: 'End' });
    const last = await screen.findByRole('button', { name: key });
    expect(document.querySelectorAll('[data-resource-row]').length).toBeLessThanOrEqual(40);
    expect(host.readFile).toHaveBeenCalledTimes(2);
    fireEvent.click(last);
  }
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(key));
});
