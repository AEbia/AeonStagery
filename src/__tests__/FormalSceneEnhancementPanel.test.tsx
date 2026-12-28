/**
 * @vitest-environment jsdom
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCENE_SCHEMA_VERSION, type CurrentSceneDocument } from '../api/types/semantic-scene';
import {
  TemplatePackageCatalog,
  createLoadedTemplatePackage,
} from '../services/template-package';
import type { ModelCapabilityPort } from '../services/ai-authoring/ModelCapabilityPort';
import { FormalSceneEnhancementPanel } from '../ui/FormalSceneEnhancementPanel';

const mocks = vi.hoisted(() => ({
  document: {
    schemaVersion: 5 as const,
    sceneId: 'scene-1',
    meta: {
      title: '测试场景',
      characters: [{
        id: 'char-hero',
        name: 'Hero',
        model: 'hero.model3.json',
      }],
    },
    statements: [],
  } as CurrentSceneDocument,
  composition: {
    llm: {},
    configuration: { requestBudget: { maxConcurrentRequests: 2 } },
  },
  characterAdapter: {
    getModelDataFromPath: vi.fn(async () => ({ motions: ['hero/wave01'], expressions: [] })),
  },
  templatePackages: null as TemplatePackageCatalog | null,
  documentVersion: 1,
}));

const orchestratorMocks = vi.hoisted(() => ({
  constructorOptions: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../ui/context/AppContext', () => ({
  useApp: () => ({
    adapters: { character: mocks.characterAdapter },
    services: {
      aiProse: mocks.composition,
      templatePackages: mocks.templatePackages,
      semanticAuthoring: {},
      fileAccess: {
        readFile: async (path: string) => ({ path, data: JSON.stringify({ FileReferences: { Motions: { 'hero/wave01': [{ File: 'wave.motion3.json' }] } } }) }),
        readAsset: async (path: string) => ({ path, data: '' }),
      },
    },
  }),
  useDocumentStore: () => ({ version: mocks.documentVersion }),
  useSemanticAuthoringService: () => ({}),
  useProjectWorkspaceService: () => undefined,
}));

vi.mock('../ui/store/storeHooks', () => ({
  useSemanticDocument: () => ({ document: mocks.document }),
}));

vi.mock('../ui/SettingsStore', () => ({
  useSettings: () => ({
    settings: { aiProse: { targetBatchSize: 4000 } },
    setSetting: vi.fn(),
  }),
}));

vi.mock('../ui/Toast', () => ({ showToast: vi.fn() }));

vi.mock('../services/ai-authoring/FormalEnhancementOrchestrator', () => ({
  FormalEnhancementOrchestrator: class {
    constructor(options: Record<string, unknown>) {
      orchestratorMocks.constructorOptions = options;
    }

    resolveAutoSegmentation = vi.fn();
    runPerformance = vi.fn();
  },
}));

function profilePackage() {
  return createLoadedTemplatePackage({
    manifestSchemaVersion: 2,
    template: {
      id: 'test.profile',
      name: 'Profile Package',
      version: '1.0.0',
      compatibility: { sceneSchemaVersion: SCENE_SCHEMA_VERSION },
    },
    performanceProfiles: [{
      id: 'test.performance',
      name: 'Test Profile',
      schemaVersion: 1,
      characters: [{
        id: 'hero',
        aliases: ['Hero'],
        motions: [{ key: 'hero/wave01', description: '挥手' }],
      }],
    }],
  }, { scope: 'user', packageRoot: '/tmp/test/profile' });
}

afterEach(() => {
  vi.clearAllMocks();
  orchestratorMocks.constructorOptions = undefined;
  mocks.templatePackages = null;
});

describe('FormalSceneEnhancementPanel', () => {
  it('keeps formal enhancement focused on performance and omits the cinematic stage', async () => {
    mocks.templatePackages = new TemplatePackageCatalog([profilePackage()]);

    render(<FormalSceneEnhancementPanel />);

    await waitFor(() => expect(orchestratorMocks.constructorOptions).toBeTruthy());
    await act(async () => {
      await Promise.resolve();
    });

    const options = orchestratorMocks.constructorOptions! as {
      modelCapabilities: ModelCapabilityPort;
      cinematicCapabilities?: Record<string, unknown>;
    };
    const snapshot = await options.modelCapabilities.queryAt({
      document: mocks.document,
      locator: { kind: 'insert-statement', statementIndex: 0, time: 0, target: 'char-hero' },
    });
    expect(snapshot).toMatchObject({ status: 'ready', motions: [{ key: 'hero/wave01', description: '挥手' }] });
    expect(mocks.characterAdapter.getModelDataFromPath).not.toHaveBeenCalled();
    expect(options.cinematicCapabilities).toBeUndefined();
    expect(screen.getByText('正式增强')).toBeTruthy();
    expect(screen.queryByText('电影感')).toBeNull();
    expect(screen.getByText('预览应用')).toBeTruthy();
  });
});
