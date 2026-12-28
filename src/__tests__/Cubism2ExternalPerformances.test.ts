// @vitest-environment jsdom
import fs from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { installCubism2ExternalPerformances } from '../engine/runtime/Cubism2ExternalPerformances';
import { Cubism2PixiLive2DModelControls } from '../engine/runtime/Cubism2PixiLive2DModelControls';
import { resolveCubism2CorePath } from './helpers/live2dRuntimeFixture';

const corePath = resolveCubism2CorePath();
interface Settings { motions: Record<string, object[]>; expressions?: object[] }
interface Manager {
  definitions: Record<string, object[]>;
  motionGroups: Record<string, { getFadeIn(): number; getFadeOut(): number }[]>;
  expressionManager?: { definitions: { name: string }[]; expressions: unknown[]; getExpressionIndex(name: string): number };
  destroy(): void;
}
interface Core { setParamFloat(id: string, value: number): void }
let vendor: {
  CubismLegacyModelSettings: new (json: object) => Settings;
  CubismLegacyMotionManager: new (parent: object) => Manager;
};
let CoreModel: new () => Core;

beforeAll(async () => {
  if (!corePath) return;
  new Function(fs.readFileSync(corePath, 'utf8')).call(globalThis);
  Object.assign(window, { Live2D: Reflect.get(globalThis, 'Live2D') });
  CoreModel = Reflect.get(globalThis, 'Live2DModelWebGL') as typeof CoreModel;
  vendor = await import('untitled-pixi-live2d-engine/cubism-legacy') as unknown as typeof vendor;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.skipIf(!corePath)('external packages through the real Cubism 2 SDK', () => {
  it('registers playable and sampleable motions and lazy expressions without changing model settings', async () => {
    const settings = new vendor.CubismLegacyModelSettings({ model: 'probe.moc', textures: [], url: 'file:///probe/model.json', motions: {} });
    const coreModel = new CoreModel();
    coreModel.setParamFloat('PARAM_ANGLE_X', 0);
    const manager = new vendor.CubismLegacyMotionManager({ settings, options: { motionPreload: 'NONE' } });
    const model = { internalModel: { settings, coreModel, motionManager: manager } };
    const controls = new Cubism2PixiLive2DModelControls();
    const motion = '#Live2D Motion Data\n$fps=30\nPARAM_ANGLE_X=0,10,20,30\n';
    const expression = JSON.stringify({ params: [{ id: 'PARAM_ANGLE_X', val: 10, calc: 'add' }] });
    vi.stubGlobal('fetch', vi.fn(async (uri: string) => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode(uri.endsWith('.mtn') ? motion : expression).buffer })));
    installCubism2ExternalPerformances(model);
    const key = '@performance/motion/probe';
    expect(await controls.registerExternalMotion(model, key, { source: 'wave.mtn', runtimeUri: 'file:///wave.mtn' }, { fadeIn: 0, fadeOut: 0.2 })).toMatchObject({ status: 'compatible' });
    expect(settings.motions).toEqual({});
    expect(controls.getAvailableMotions(model)).toContain(key);
    expect(controls.hasMotionGroup(model, key)).toBe(true);
    expect(manager.motionGroups[key][0].getFadeIn()).toBe(0);
    expect(manager.motionGroups[key][0].getFadeOut()).toBe(200);
    expect(await controls.startMotion(model, key, 3, 0)).toMatchObject({ ok: true });
    expect(await controls.sampleMotion(model, key, { fps: 30 })).toMatchObject({ status: 'sampled', curves: [{ parameterId: 'PARAM_ANGLE_X' }] });
    const expressionKey = '@performance/expression/probe';
    expect(await controls.registerExternalExpression(model, expressionKey, { source: 'smile.exp.json', runtimeUri: 'file:///smile.exp.json' })).toMatchObject({ status: 'compatible' });
    expect(settings.expressions).toBeUndefined();
    expect(manager.expressionManager?.getExpressionIndex(expressionKey)).toBeGreaterThanOrEqual(0);
    expect(controls.getAvailableExpressions(model)).toContain(expressionKey);
    controls.unregisterExternalPerformance(model, key);
    controls.unregisterExternalPerformance(model, expressionKey);
    expect(controls.hasMotionGroup(model, key)).toBe(false);
    expect(manager.expressionManager?.getExpressionIndex(expressionKey)).toBe(-1);
    manager.destroy();
  });
});
