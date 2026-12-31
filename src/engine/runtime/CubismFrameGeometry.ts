interface CubismCore {
  update(): void;
  getParameterValues(): Float32Array;
}

function matches(previous: Float32Array | undefined, current: Float32Array): boolean {
  if (previous?.length !== current.length) return false;
  for (let index = 0; index < current.length; index++) {
    if (previous[index] !== current[index]) return false;
  }
  return true;
}

function skipDeformation(): void {}

/**
 * The SDK evaluates motion, expression, physics and pose, calls Core.update()
 * to deform vertices, then reloads the saved (pre-expression) parameters.
 * Snapshot frames only consume the evaluated inputs. A seek needs vertices
 * once, after the last overlay, even if several SDK passes were required.
 */
export class CubismFrameGeometry {
  private pendingSeek?: symbol;
  private parameters?: Float32Array;
  private opacities?: Float32Array;
  private boundsDirty = true;

  constructor(
    private readonly core: CubismCore,
    private readonly getOpacities: () => Float32Array,
  ) {}

  deferSeek(): (commit: boolean) => void {
    const token = Symbol();
    this.pendingSeek = token;
    return commit => {
      if (token !== this.pendingSeek) return;
      this.pendingSeek = undefined;
      if (commit) this.sync();
    };
  }

  evaluate(update: () => void, snapshotOnly: boolean): void {
    if (!snapshotOnly && !this.pendingSeek) {
      update();
      this.recordInputs();
      return;
    }

    // Only intercept this instance during the synchronous SDK call. Never
    // leave a replaced Core method installed across an await or SDK failure.
    const deform = this.core.update;
    this.core.update = skipDeformation;
    try {
      update();
    } finally {
      this.core.update = deform;
    }
  }

  sync(): void {
    if (this.pendingSeek) return;
    // The stage also submits external inputs while paused. Compare actual
    // buffers so direct parameter edits and part opacity changes still draw.
    if (matches(this.parameters, this.core.getParameterValues())
      && matches(this.opacities, this.getOpacities())) return;
    this.core.update();
    this.recordInputs();
  }

  private recordInputs(): void {
    const parameters = this.core.getParameterValues();
    const opacities = this.getOpacities();
    this.parameters ??= new Float32Array(parameters.length);
    this.opacities ??= new Float32Array(opacities.length);
    this.parameters.set(parameters);
    this.opacities.set(opacities);
    this.boundsDirty = true;
  }

  prepareBounds(prepare: () => void, force: boolean): void {
    if (!this.boundsDirty && !force) return;
    prepare();
    this.boundsDirty = false;
  }
}
