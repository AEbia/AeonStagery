/** @vitest-environment jsdom */
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AiProseEnhancementStateV1 } from '../api/types/ai-prose-enhancement';
import { DEFAULT_PROJECT_ASSET_ROOTS, type ProjectState } from '../api/types/project';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import type { AiProseLlmService } from '../services/ai-authoring/AiProseLlmService';
import { enhancementStageCheckpointFromSnapshot, replayEnhancementState } from '../services/ai-authoring/AiProseEnhancementRestore';
import { EnhancementProcessorRunner } from '../services/ai-authoring/EnhancementProcessorRunner';
import { buildFormalStatementGroups, buildSingleSegmentSegmentation } from '../services/ai-authoring/FormalSceneEnhancementHost';
import { CompatibleProjectSession } from '../services/project/CompatibleProjectSession';
import {
  TemplatePackageCatalog,
  createLoadedTemplatePackage,
} from '../services/template-package';
import { buildEnhancementCapabilityPorts, useEnhancementCapabilityPorts } from '../ui/hooks/useEnhancementCapabilityPorts';
import { validatePerformanceResourceCapabilities } from '../services/ai-authoring/PerformanceCapabilityGate';
import { modelDeclaration, performanceCatalogFixture } from './fixtures/performanceCatalog';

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
  it.each(['project history', 'template refresh'] as const)(
    'restores generated patches after reopening unchanged resources with different %s', async change => {
      const metadata = {
        projectId: 'project-1', name: 'Project', projectVersion: 2 as const,
        createdAt: '2026-01-01', updatedAt: '2026-01-01', defaultSceneId: 'scene-1',
        scenes: [{ id: 'scene-1', name: 'Scene', path: 'project/scene.json' }],
        assetRoots: { ...DEFAULT_PROJECT_ASSET_ROOTS },
      };
      const session = new CompatibleProjectSession(metadata, metadata);
      if (change === 'project history') session.applyTypedEdit({ ...metadata, name: 'Renamed project' });
      let project: ProjectState = {
        rootPath: '/project', projectFilePath: '/project/project.json',
        metadata: session.projection, compatibleSession: session,
      };
      const scene: CurrentSceneDocument = { ...document, statements: [{
        id: 'dialogue-1', time: 0, type: 'dialogue',
        params: { speakerId: 'char-hero', text: 'Hello', durationSeconds: 1 },
      }] };
      const fileAccess = {
        readFile: async (path: string) => ({ path, data: modelDeclaration(['hero/wave01']) }),
        readAsset: async (path: string) => ({ path, data: '' }),
      };
      const resources = {
        getCurrentProject: () => project,
        resolveForRead: async (path: string) => `${project.rootPath}/${path}`,
      };
      const templates = new TemplatePackageCatalog();
      templates.setPackages([profilePackage()]);
      if (change === 'template refresh') templates.setPackages([profilePackage()]);
      const original = renderHook(() => useEnhancementCapabilityPorts({ fileAccess, projectResources: resources, templatePackages: templates }));
      const llm = { enhancePerformance: async () => ({
        status: 'succeeded', correctionUsed: false,
        value: { version: 1, operations: [{
          kind: 'insertStatement', time: 0,
          statement: { type: 'characterPerformance', params: { target: 'char-hero', motion: 'hero/wave01' } },
        }] },
      }) } as unknown as AiProseLlmService;
      const generated = await new EnhancementProcessorRunner({ llm, modelCapabilities: original.result.current.modelCapabilityPort })
        .runPerformance({ document: scene, segmentation: buildSingleSegmentSegmentation(buildFormalStatementGroups(scene)) });
      expect(generated.status).toBe('succeeded');
      const state: AiProseEnhancementStateV1 = JSON.parse(JSON.stringify({
        version: 1, baseFingerprint: 'unchanged',
        performance: enhancementStageCheckpointFromSnapshot('performance', { ...generated, status: 'succeeded' }),
      }));
      original.unmount();

      const reopened = CompatibleProjectSession.open(session.serialize());
      if (reopened.status !== 'ready') throw new Error(reopened.status);
      project = { ...project, metadata: reopened.session.projection, compatibleSession: reopened.session };
      const reopenedTemplates = new TemplatePackageCatalog();
      reopenedTemplates.setPackages([profilePackage()]);
      const { result } = renderHook(() => useEnhancementCapabilityPorts({ fileAccess, projectResources: resources, templatePackages: reopenedTemplates }));
      const replayed = await replayEnhancementState({ document: scene, state, ports: { modelCapabilities: result.current.modelCapabilityPort } });
      expect(replayed.state.performance?.units[0]?.status).toBe('succeeded');
      expect(replayed.candidate.statements.find(statement => statement.type === 'characterPerformance')?.params.motion)
        .toEqual({ kind: 'resource', key: 'hero/wave01' });
    },
  );

  it.each([
    ['file:///D:/project/%E6%96%87%E6%A1%A3/hero.wmdl', 'D:/project/文档/'],
    ['asset://localhost/D:/project/%E6%96%87%E6%A1%A3/hero.wmdl', 'D:/project/文档/'],
    ['file:///home/artist/My%20Models/hero.wmdl', '/home/artist/My Models/'],
    ['asset://localhost//home/artist/My%20Models/hero.wmdl', '/home/artist/My Models/'],
  ])('reads local model URI %s and its relative composition members', async (model, directory) => {
    const files = new Map([
      [`${directory}hero.wmdl`, JSON.stringify({ modelRelativePath: 'models/hero.model3.json' })],
      [`${directory}models/hero.model3.json`, modelDeclaration(['wave'])],
    ]);
    const readFile = vi.fn(async (path: string) => {
      const data = files.get(path);
      if (data === undefined) throw new Error(`Missing file: ${path}`);
      return { path, data };
    });
    const { result } = renderHook(() => useEnhancementCapabilityPorts({
      fileAccess: { readFile, readAsset: async () => { throw new Error('Expected an absolute local path'); } },
    }));
    const query = {
      document: { ...document, meta: { ...document.meta, characters: [{ id: 'char-hero', name: 'Hero', model }] } },
      locator: { kind: 'insert-statement' as const, statementIndex: 0, time: 0, target: 'char-hero' },
    };
    expect(await result.current.modelCapabilityPort.queryAt(query)).toMatchObject({ status: 'ready', motions: [{ key: 'wave' }] });
    expect(readFile).toHaveBeenCalledWith(`${directory}models/hero.model3.json`);
    expect(await result.current.modelCapabilityPort.resolveSelectionAt({
      ...query, selection: { kind: 'saved', resourceKind: 'motion', key: 'wave' },
    })).toMatchObject({ ok: true });
  });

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

  it('refreshes enhancement capability ports when performancePackages publishes a change', async () => {
    const { act } = await import('@testing-library/react');
    const listeners = new Set<() => void>();
    let revision = 1;
    const performancePackages = {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      getRevision: () => revision,
      createReadSession: async () => ({
        state: { schemaVersion: 1 as const, packages: [], modelOwners: {} },
        manifests: [],
        diagnostics: [],
        models: new Map(),
        projectRoot: null,
      }),
      listForModel: async () => [],
      resolve: async () => { throw new Error('not-found'); },
    } as unknown as import('../services/live2d/PerformancePackageService').PerformancePackageService;
    const fileAccess = {
      readFile: async (path: string) => ({ path, data: modelDeclaration(['wave']) }),
      readAsset: async (path: string) => ({ path, data: '' }),
    };
    const { result } = renderHook(() => useEnhancementCapabilityPorts({ fileAccess, performancePackages }));
    const before = result.current.modelCapabilityPort;
    act(() => {
      revision += 1;
      for (const listener of listeners) listener();
    });
    expect(result.current.modelCapabilityPort).not.toBe(before);
  });
});
