import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';

const runtime = buildSync({
  entryPoints: ['src/engine/runtime/CubismDrawState.ts'],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'drawState',
}).outputFiles[0].text;

test.use({ video: 'off', launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } });

test('Cubism saves the same GL state as native queries across models, failures and renderer changes', async ({ page }) => {
  await page.addScriptTag({ content: runtime });
  const result = await page.evaluate(() => {
    const { CubismDrawState } = (window as unknown as {
      drawState: typeof import('../../src/engine/runtime/CubismDrawState');
    }).drawState;
    const first = new CubismDrawState();
    const second = new CubismDrawState();
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2')!;
    const other = document.createElement('canvas').getContext('webgl2')!;
    const original = gl.cullFace;
    const query = gl.getParameter.bind(gl);
    const keys = [gl.CULL_FACE_MODE, gl.FRONT_FACE, gl.COLOR_WRITEMASK, gl.BLEND_SRC_RGB,
      gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA, gl.VIEWPORT];
    const queries: number[] = [];
    const countQuery = (key: number) => {
      queries.push(key);
      return query(key);
    };
    gl.getParameter = countQuery;
    const check = () => {
      for (const key of keys) {
        if (JSON.stringify(gl.getParameter(key)) !== JSON.stringify(query(key))) {
          throw new Error('Unexpected WebGL state for ' + key);
        }
      }
    };
    first.draw(gl, check);
    gl.cullFace(gl.FRONT);
    gl.frontFace(gl.CW);
    gl.colorMask(false, true, false, true);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    queries.length = 0;
    second.draw(gl, check);
    const reads = queries.splice(0);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ZERO);
    gl.cullFace(gl.BACK);
    gl.viewport(1, 2, 3, 4);
    first.draw(gl, check);
    first.draw(other, () => other.frontFace(other.CCW));
    const shared = gl.cullFace !== original;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    queries.length = 0;
    second.draw(gl, check);
    const refreshed = queries.length === keys.length;
    try {
      second.draw(gl, () => { throw new Error('failed draw'); });
    } catch {
      // The renderer must still have its original getter after a failed draw.
    }
    const restored = gl.getParameter === countQuery;
    first.release();
    second.release();
    return { reads, viewport: gl.VIEWPORT, shared, refreshed, restored, released: gl.cullFace === original };
  });
  expect(result.reads).toEqual([result.viewport]);
  expect(result).toMatchObject({ shared: true, refreshed: true, restored: true, released: true });
});
