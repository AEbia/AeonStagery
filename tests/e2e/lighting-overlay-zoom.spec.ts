import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = ts.transpileModule(
  readFileSync('src/engine/StageLayers.ts', 'utf8').replace(/^import .*$/gm, '').replace('export function', 'function'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText;

test.use({ video: 'off', launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } });

test('lighting at 1.34 zoom leaves the scene edge and subtitle pixels in place', async ({ page }) => {
  await page.addScriptTag({ path: 'node_modules/pixi.js/dist/pixi.min.js' });
  await page.addScriptTag({ content: source });
  const frames = await page.evaluate(async () => {
    const { PIXI, createStageLayers } = window as any;
    const app = new PIXI.Application();
    await app.init({ width: 1920, height: 1080, preference: 'webgl' });
    app.stop();
    try {
      const { layers, sceneContainer } = createStageLayers(app.stage);
      sceneContainer.pivot.set(960, 540);
      sceneContainer.position.set(960, 540);
      sceneContainer.scale.set(1.34);
      layers.get('background').addChild(new PIXI.Graphics().rect(0, 0, 1200, 1080).fill(0xffffff));
      layers.get('subtitle').addChild(new PIXI.Graphics().rect(800, 990, 320, 40).fill(0xffffff));
      const tint = new PIXI.Graphics().rect(0, 0, 1920, 1080).fill(0xff0000);
      tint.alpha = 0.5;
      const layer = layers.get('lightingOverlay');
      return [null, 'multiply', 'darken', null].map(mode => {
        if (tint.parent) layer.removeChild(tint);
        if (mode) {
          tint.blendMode = mode;
          layer.addChild(tint);
        }
        app.renderer.render(app.stage);
        const { pixels } = app.renderer.extract.pixels({
          target: app.stage, frame: new PIXI.Rectangle(0, 0, 1920, 1080), resolution: 1,
        });
        const green = (x: number, y: number) => pixels[4 * (1920 * y + x) + 1];
        return [green(1280, 540), green(1284, 540), green(960, 1010)];
      });
    } finally {
      app.destroy(true, { children: true });
    }
  });
  expect(frames[0]).toEqual([255, 0, 255]);
  for (const frame of frames.slice(1, 3)) {
    expect(frame[0]).toBeCloseTo(128, -1);
    expect(frame.slice(1)).toEqual([0, 255]);
  }
  expect(frames[3]).toEqual(frames[0]);
});
