// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import {
  createExternalLibraryMount,
  hasExternalLibraryMountPath,
  normalizeExternalLibraryMounts,
  rebindExternalLibraryMount,
} from '../ui/SettingsStore';

describe('external library mount settings', () => {
  it('migrates legacy path arrays to deterministic stable mount ids', () => {
    expect(normalizeExternalLibraryMounts(undefined, [
      'C:/Libraries/WebGAL SV',
      'D:/Shared/WebGAL SV',
    ])).toEqual([
      { id: 'webgal-sv', path: 'C:/Libraries/WebGAL SV' },
      { id: 'webgal-sv-2', path: 'D:/Shared/WebGAL SV' },
    ]);
  });

  it('preserves a mount id when its machine-local path is replaced', () => {
    const mount = createExternalLibraryMount('C:/Libraries/WebGAL SV', []);
    const rebound = { ...mount, path: 'D:/Libraries/WebGAL SV' };

    expect(rebound).toEqual({ id: 'webgal-sv', path: 'D:/Libraries/WebGAL SV' });
  });

  it('preserves both stable ids when a mount is rebound to another mount path', () => {
    const mounts = [
      { id: 'library-a', path: 'E:/Library' },
      { id: 'library-b', path: 'F:/Library' },
    ];

    expect(rebindExternalLibraryMount(mounts, 1, ' E:\\Library\\ ')).toEqual([
      { id: 'library-a', path: 'E:/Library' },
      { id: 'library-b', path: 'E:/Library' },
    ]);
  });

  it('matches an existing mount through canonical path comparison', () => {
    const mounts = [{ id: 'library', path: 'E:/Library' }];

    expect(hasExternalLibraryMountPath(mounts, ' e:\\library\\ ')).toBe(true);
  });

  it('normalizes persisted ids and drops blank legacy roots', () => {
    expect(normalizeExternalLibraryMounts([
      { id: 'Shared Library', path: ' E:\\Shared\\ ' },
      { id: 'ignored', path: ' ' },
    ], undefined)).toEqual([
      { id: 'shared-library', path: 'E:/Shared' },
    ]);
  });
});

it('keeps explicit profile edits out of the default origin cache', async () => {
  vi.resetModules();
  const { settingsManager } = await import('../ui/SettingsStore');
  const local = [{ id: 'local', path: 'C:/local' }];
  const explicit = [{ id: 'custom', path: 'C:/custom' }];
  const key = 'aeonstagery_settings';
  const previous = localStorage.getItem(key);
  try {
    settingsManager.set('externalLibraryMounts', local);
    settingsManager.useExplicitProfileMounts(explicit);
    expect(settingsManager.get('externalLibraryMounts')).toEqual(explicit);
    settingsManager.set('externalLibraryMounts', []);
    expect(JSON.parse(localStorage.getItem(key)!).externalLibraryMounts).toEqual(local);
  } finally {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});
