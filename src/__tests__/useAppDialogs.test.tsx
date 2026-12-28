/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventBus } from '../api/events';
import { useAppDialogs } from '../ui/hooks/useAppDialogs';

vi.mock('../ui/SettingsStore', () => ({
  useSettings: () => ({ settings: { autoShowChangelogOnUpdate: false, showLive2DRuntimeSetupOnStartup: false } }),
}));
vi.mock('../services/announcements/ChangelogService', () => ({
  defaultChangelogService: { hasUnread: () => false },
}));
vi.mock('../services/live2d/live2dRuntimeDetection', () => ({
  detectLive2DRuntimeStatus: async () => ({ cubism2: true, cubism3Plus: true, missingAny: false }),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  eventBus.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useAppDialogs', () => {
  it('opens the standalone performance workspace for Inspector and legacy links while settings finish closing', async () => {
    const { result } = renderHook(useAppDialogs);
    await act(async () => { await eventBus.emit('ui:openPerformanceWorkbench'); });
    expect(result.current.showPerformanceWorkbench).toBe(true);
    expect(result.current.isSettingsOpen).toBe(false);
    act(() => result.current.setShowPerformanceWorkbench(false));
    await act(async () => { await eventBus.emit('ui:openSettings', { tab: 'templates' }); });
    act(() => result.current.handleCloseSettings());
    await act(async () => { await eventBus.emit('ui:openSettings', { tab: 'live2d-resources' }); });
    expect(result.current.showPerformanceWorkbench).toBe(true);
    act(() => vi.advanceTimersByTime(220));
    expect(result.current.isSettingsOpen).toBe(false);
    expect(result.current.isSettingsClosing).toBe(false);
  });

  it('closes settings after its exit animation', async () => {
    const { result } = renderHook(useAppDialogs);
    await act(async () => { await eventBus.emit('ui:openSettings', { tab: 'templates' }); });
    act(() => result.current.handleCloseSettings());
    expect(result.current.isSettingsClosing).toBe(true);
    act(() => vi.advanceTimersByTime(220));
    expect(result.current.isSettingsOpen).toBe(false);
    expect(result.current.isSettingsClosing).toBe(false);
  });

  it('cancels a pending close when settings reopen on another tab', async () => {
    const { result } = renderHook(useAppDialogs);
    await act(async () => { await eventBus.emit('ui:openSettings', { tab: 'templates' }); });
    act(() => result.current.handleCloseSettings());
    await act(async () => { await eventBus.emit('ui:openSettings', { tab: 'shortcuts' }); });
    act(() => vi.advanceTimersByTime(220));
    expect(result.current.isSettingsOpen).toBe(true);
    expect(result.current.isSettingsClosing).toBe(false);
    expect(result.current.settingsInitialTab).toBe('shortcuts');
  });

  it('removes the pending close timer and event subscriptions on unmount', async () => {
    const subscribe = eventBus.on.bind(eventBus);
    const unsubscribes: Array<() => void> = [];
    vi.spyOn(eventBus, 'on').mockImplementation((event, handler) => {
      const unsubscribe = vi.fn(subscribe(event, handler));
      unsubscribes.push(unsubscribe);
      return unsubscribe;
    });
    const { result, unmount } = renderHook(useAppDialogs);
    await act(async () => { await eventBus.emit('ui:openSettings'); });
    act(() => result.current.handleCloseSettings());
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    for (const unsubscribe of unsubscribes) {
      expect(unsubscribe).toHaveBeenCalledOnce();
    }
  });

  it('retains launch context when opening the performance workbench and clears it on legacy settings link', async () => {
    const { result } = renderHook(useAppDialogs);
    await act(async () => {
      await eventBus.emit('ui:openPerformanceWorkbench', {
        characterId: 'anon',
        characterName: '千早爱音',
        modelPath: 'figure/anon/model.model3.json',
        kind: 'motion',
        key: 'daily@anon:wave',
      });
    });
    expect(result.current.showPerformanceWorkbench).toBe(true);
    expect(result.current.performanceWorkbenchContext).toEqual({
      characterId: 'anon',
      characterName: '千早爱音',
      modelPath: 'figure/anon/model.model3.json',
      kind: 'motion',
      key: 'daily@anon:wave',
    });
    await act(async () => { await eventBus.emit('ui:openSettings', { tab: 'live2d-resources' }); });
    expect(result.current.performanceWorkbenchContext).toBeUndefined();
  });

  it('retains dialogue context when opening voice authoring and defaults free text', async () => {
    const { result } = renderHook(useAppDialogs);
    await act(async () => { await eventBus.emit('ui:openVoiceWorkbench', {
      mode: 'dialogue', statementId: 'dialogue', characterId: 'alice', text: 'Hello',
    }); });
    expect(result.current.showVoiceWorkbench).toBe(true);
    expect(result.current.voiceWorkbenchContext).toMatchObject({
      mode: 'dialogue', statementId: 'dialogue', characterId: 'alice', text: 'Hello',
    });
    await act(async () => { await eventBus.emit('ui:openVoiceWorkbench'); });
    expect(result.current.voiceWorkbenchContext).toEqual({ mode: 'free', text: '' });
  });
});
