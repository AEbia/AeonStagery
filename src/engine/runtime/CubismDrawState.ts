type GL = WebGLRenderingContext;

const contexts = new WeakMap<GL, ReturnType<typeof observeState>>();

/**
 * Cubism saves and restores the GL state around every model. On Chromium,
 * querying even CULL_FACE_MODE can wait for all preceding GPU commands.
 * Observe actual writes on the shared context, including Pixi's resets and
 * other models' draws. Only answer queries during the synchronous SDK draw.
 * Bindings, buffers, viewport and all other queries always go to WebGL.
 */
function observeState(gl: GL) {
  const { cullFace, frontFace, colorMask, blendFunc, blendFuncSeparate } = gl;
  let cull: number | undefined;
  let front: number | undefined;
  let mask: boolean[] | undefined;
  let normalBlend = false;
  const reset = () => {
    cull = front = mask = undefined;
    normalBlend = false;
  };
  const setters = {
    cullFace(mode: number) {
      cullFace.call(gl, mode);
      cull = mode === gl.FRONT || mode === gl.BACK || mode === gl.FRONT_AND_BACK ? mode : undefined;
    },
    frontFace(mode: number) {
      frontFace.call(gl, mode);
      front = mode === gl.CW || mode === gl.CCW ? mode : undefined;
    },
    colorMask(r: boolean, g: boolean, b: boolean, a: boolean) {
      colorMask.call(gl, r, g, b, a);
      mask = [!!r, !!g, !!b, !!a];
    },
    blendFunc(src: number, dst: number) {
      blendFunc.call(gl, src, dst);
      normalBlend = src === gl.ONE && dst === gl.ONE_MINUS_SRC_ALPHA;
    },
    blendFuncSeparate(src: number, dst: number, srcAlpha: number, dstAlpha: number) {
      blendFuncSeparate.call(gl, src, dst, srcAlpha, dstAlpha);
      normalBlend = src === gl.ONE && dst === gl.ONE_MINUS_SRC_ALPHA && srcAlpha === src && dstAlpha === dst;
    },
  };
  const originals = { cullFace, frontFace, colorMask, blendFunc, blendFuncSeparate };
  Object.assign(gl, setters);
  gl.canvas.addEventListener('webglcontextrestored', reset);

  return {
    gl,
    users: 0,
    draw(render: () => void) {
      const getParameter = gl.getParameter;
      gl.getParameter = (key: number) => {
        if (key === gl.CULL_FACE_MODE && cull !== undefined) return cull;
        if (key === gl.FRONT_FACE && front !== undefined) return front;
        if (key === gl.COLOR_WRITEMASK && mask) return mask.slice();
        if (normalBlend) {
          if (key === gl.BLEND_SRC_RGB || key === gl.BLEND_SRC_ALPHA) return gl.ONE;
          if (key === gl.BLEND_DST_RGB || key === gl.BLEND_DST_ALPHA) return gl.ONE_MINUS_SRC_ALPHA;
        }
        return getParameter.call(gl, key);
      };
      try {
        render();
      } finally {
        gl.getParameter = getParameter;
      }
    },
    release() {
      if (--this.users > 0) return;
      gl.canvas.removeEventListener('webglcontextrestored', reset);
      for (const key of Object.keys(setters) as (keyof typeof setters)[]) {
        if (gl[key] === setters[key]) Reflect.set(gl, key, originals[key]);
      }
      contexts.delete(gl);
    },
  };
}

/** One lease per model, including when a model moves between renderers. */
export class CubismDrawState {
  private context?: ReturnType<typeof observeState>;

  draw(gl: GL, render: () => void): void {
    if (!gl?.canvas || gl.isContextLost()) return render();
    if (this.context?.gl !== gl) {
      this.release();
      this.context = contexts.get(gl) ?? observeState(gl);
      this.context.users++;
      contexts.set(gl, this.context);
    }
    this.context.draw(render);
  }

  release(): void {
    this.context?.release();
    this.context = undefined;
  }
}
