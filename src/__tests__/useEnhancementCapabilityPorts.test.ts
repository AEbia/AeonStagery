/** @vitest-environment jsdom */
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import {
  TemplatePackageCatalog,
  createLoadedTemplatePackage,
} from '../services/template-package';
import { buildEnhancementCapabilityPorts, useEnhancementCapabilityPorts } from '../ui/hooks/useEnhancementCapabilityPorts';
import { validatePerformanceResourceCapabilities } from '../services/ai-authoring/PerformanceCapabilityGate';
import { performanceCatalogFixture } from './fixtures/performanceCatalog';

const document: CurrentSceneDocument = {
  schemaVersion: 5,
  sceneId: 'scene-1',
  meta: {
    title: 'Test scene',
    characters: [{ id: 'char-hero', name: 'Hero', model: 'hero.model3.json' }],
  },
  statements: [],
};

function profilePackage() {
  return createLoadedTemplatePackage({
    manifestSchemaVersion: 2,
    template: {
      id: 'test.profile',
      name: 'Profile Package',
      version: '1.0.0',
      compatibility: { sceneSchemaVersion: SCENE_SCHEMA_VERSION },
    },
    cameraPresets: [{ id: 'camera.test' }],
    lightingPresets: [{ id: 'lighting.test' }],
    visualRecipes: [{ id: 'recipe.test' }],
    performanceProfiles: [{
      id: 'test.performance',
      name: 'Test Profile',
      schemaVersion: 1,
      characters: [{
        id: 'hero',
        aliases: ['Hero'],
        motions: [{ key: 'hero/wave01', description: 'wave' }],
      }],
    }],
  }, { scope: 'user', packageRoot: '/tmp/test/profile' });
}

describe('buildEnhancementCapabilityPorts', () => {
  it('wires fresh candidate-position catalog reads through the production hook', async () => {
    const candidate: CurrentSceneDocument = {
      ...document,
      statements: [
        { id: 'swap', type: 'characterPresence', time: 1, params: { id: 'char-hero', mode: 'enter', model: 'outfit.model3.json' } },
        { id: 'act', type: 'characterPerformance', time: 2, params: { target: 'char-hero', motion: { kind: 'resource', key: 'outfit-only' } } },
      ],
    };
    let readable = true;
    const readFile = vi.fn(async (path: string) => {
      if (!readable) throw new Error('Read failed');
      return { path, data: JSON.stringify({ FileReferences: { Motions: { 'outfit-only': [{ File: 'wave.motion3.json' }] } } }) };
    });
    const { result } = renderHook(() => useEnhancementCapabilityPorts({
      fileAccess: { readFile, readAsset: async reference => ({ path: `/project/${reference}`, data: '' }) },
    }));

    expect(await validatePerformanceResourceCapabilities(candidate, result.current.modelCapabilityPort)).toEqual([]);
    expect(readFile).toHaveBeenCalledWith('/project/outfit.model3.json');
    readable = false;
    expect(await validatePerformanceResourceCapabilities(candidate, result.current.modelCapabilityPort)).toContainEqual(expect.objectContaining({ code: 'model_capabilities_unavailable' }));
    readable = true;
    expect(await validatePerformanceResourceCapabilities(candidate, result.current.modelCapabilityPort)).toEqual([]);
  });

  it('attaches shared catalog annotations and preserves disabled preset selection', async () => {
    const fixture = performanceCatalogFixture({ motions: ['hero/wave01'] });
    const templates = new TemplatePackageCatalog([profilePackage()]);
    const query = { document, locator: { kind: 'insert-statement' as const, statementIndex: 0, time: 0, target: 'char-hero' } };
    fixture.files.set('hero.model3.json', fixture.files.get('default.model3.json')!);
    const enabled = buildEnhancementCapabilityPorts({ templatePackages: templates, performanceCatalog: fixture.catalog });
    const snapshot = await enabled.modelCapabilityPort.queryAt(query);
    expect(snapshot.status).toBe('ready');
    expect(snapshot.motions).toEqual([{ key: 'hero/wave01', description: 'wave' }]);
    const disabled = buildEnhancementCapabilityPorts({ templatePackages: templates, enabledTemplateIds: [], performanceCatalog: fixture.catalog });
    expect(disabled.cinematicCapabilityPort).toEqual({ cameraPresets: [], lightingPresets: [], visualRecipeIds: [] });
    const withoutProfile = await disabled.modelCapabilityPort.queryAt(query);
    expect(withoutProfile.motions).toEqual([{ key: 'hero/wave01' }]);
    expect(withoutProfile.revision).not.toBe(snapshot.revision);
  });

  it('keeps an empty template selection distinct from unrestricted access through hook updates', async () => {
    const catalog = new TemplatePackageCatalog([profilePackage()]);
    const fileAccess = { readFile: async (path: string) => ({ path, data: JSON.stringify({ FileReferences: { Motions: { 'hero/wave01': [{ File: 'wave.motion3.json' }] } } }) }), readAsset: async (path: string) => ({ path, data: '' }) };
    const query = { document, locator: { kind: 'insert-statement' as const, statementIndex: 0, time: 0, target: 'char-hero' } };
    const { result, rerender } = renderHook(({ ids }: { ids: string[] | null }) => useEnhancementCapabilityPorts({ fileAccess, templatePackages: catalog, enabledTemplateIds: ids }), { initialProps: { ids: ['test.profile'] as string[] | null } });
    expect((await result.current.modelCapabilityPort.queryAt(query)).motions[0]?.description).toBe('wave');
    rerender({ ids: [] });
    expect((await result.current.modelCapabilityPort.queryAt(query)).motions[0]?.description).toBeUndefined();
    expect(result.current.cinematicCapabilityPort.cameraPresets).toEqual([]);
    rerender({ ids: null });
    expect((await result.current.modelCapabilityPort.queryAt(query)).motions[0]?.description).toBe('wave');
  });

  it('distinguishes an unavailable reader, an unconfigured character and a successful empty model', async () => {
    const query = { document, locator: { kind: 'insert-statement' as const, statementIndex: 0, time: 0, target: 'char-hero' } };
    const missingReader = buildEnhancementCapabilityPorts({});
    expect((await missingReader.modelCapabilityPort.queryAt(query)).status).toBe('failed');
    const unconfigured = { ...document, meta: { ...document.meta, characters: [{ id: 'char-hero', name: 'Hero' }] } };
    expect((await missingReader.modelCapabilityPort.queryAt({ ...query, document: unconfigured })).status).toBe('unconfigured');
    const fixture = performanceCatalogFixture();
    fixture.files.set('hero.model3.json', fixture.files.get('default.model3.json')!);
    const empty = await buildEnhancementCapabilityPorts({ performanceCatalog: fixture.catalog }).modelCapabilityPort.queryAt(query);
    expect(empty).toMatchObject({ status: 'ready', motions: [], expressions: [] });
  });
});
