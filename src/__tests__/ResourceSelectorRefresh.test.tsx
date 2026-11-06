/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PerformanceSceneContext } from '../services/live2d/PerformanceSceneContext';
import { useCharacterModelData } from '../ui/timeline/inspector/useModelData';
import { Live2DResourceSelect } from '../ui/timeline/inspector/Live2DResourceSelect';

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
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); host.count = 1; });

it.each((['motion', 'expression'] as const).flatMap(kind =>
  (['scroll', 'search', 'keyboard'] as const).map(method => ({ kind, method })),
))('opens a large $kind catalog and selects its last resource by $method', async ({ kind, method }) => {
  host.count = 1000;
  if (method === 'scroll' || method === 'keyboard') {
    // Long labels and descriptions produce rows of different measured heights.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.dataset.optionIndex;
      return new DOMRect(0, 0, 240, index === undefined ? 32 : Number(index) % 2 ? 128 : 84);
    });
  }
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
  expect(document.querySelectorAll('.searchable-option').length).toBeLessThanOrEqual(40);
  const prefix = kind === 'motion' ? 'wave' : 'smile';
  await screen.findByRole('option', { name: prefix });
  expect(host.readFile).toHaveBeenCalledTimes(2);
  const key = `${prefix}999`;
  const search = screen.getByRole('searchbox');
  if (method === 'keyboard') {
    const list = screen.getByRole('listbox', { name: '可选项' });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 180 });
    fireEvent.keyDown(search, { key: 'End' });
    const last = screen.getByRole('option', { name: key });
    expect(search.getAttribute('aria-activedescendant')).toBe(last.id);
    const row = last.closest<HTMLElement>('.searchable-option')!;
    expect(list.scrollTop + list.clientHeight).toBeGreaterThanOrEqual(Number.parseFloat(row.style.top) + row.getBoundingClientRect().height);
    fireEvent.keyDown(search, { key: 'Enter' });
  } else {
    if (method === 'scroll') {
      fireEvent.scroll(screen.getByRole('listbox', { name: '可选项' }), { target: { scrollTop: 1_000_000 } });
      fireEvent.click(screen.getByRole('button', { name: `预览 ${key}` }));
      await screen.findByTitle(kind === 'motion' ? '动作预览模型' : '表情预览模型');
      expect(onChange).not.toHaveBeenCalled();
    } else fireEvent.change(search, { target: { value: key } });
    expect(document.querySelectorAll('.searchable-option').length).toBeLessThanOrEqual(40);
    expect(host.readFile).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('option', { name: key }));
  }
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(key));
});
