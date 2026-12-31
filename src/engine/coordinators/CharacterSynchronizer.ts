import { STAGE_WIDTH, STAGE_HEIGHT } from '../StageDimensions';
import type { CharacterInfo } from '../../api/types/character';
import { snapshotBelongsToLifecycle, type SnapshotStore } from '../SnapshotStore';
import type { ProxyRegistry } from './ProxyRegistry';
import type { CharacterMotionOutput } from '../../api/types/semantic-scene';
import type { CharacterSeekRestoreInput } from '../Live2DManager';
import type { ModelSnapshot } from '../Live2DConfig';
import type { Live2DSeekExpressionState } from '../Live2DRuntimeAdapter';
import { resolveLookAtFocus } from '../lookAtFocus';
import { seekProfiler } from '../SeekProfiler';
import { motionCurveCache, type CachedResourceMotion, type MotionCurveCacheSource } from '../live2d/motionCurveCache';
import type { Live2DMotionSamplingResult } from '../runtime/Live2DRuntimeContracts';

interface DesiredCharState {
  id: string;
  model?: string;
  config: Record<string, unknown>;
  /** Scene time of the latest addCharacter for this on-stage lifetime. */
  lifecycleStartTime?: number;
  position?: [number, number];
  scale?: number;
  rotation?: number;
  opacity?: number;
  motion?: { output: CharacterMotionOutput; priority?: number; time?: number } | null;
  expression?: {
    key: string | null | undefined;
    time?: number;
    /** Expression in effect immediately before the target's start time. */
    previousKey?: string | null;
  } | null;
  lookAt?: {
    /** Gaze target: another character's id (“注视目标”). */
    target?: string;
    point?: readonly [number, number];
    /** Runtime actions written before the point tuple contract. */
    focusX?: number;
    focusY?: number;
    enabled?: boolean;
    intensity?: number;
    /** Reconstruction metadata for rendering an in-progress gaze transition. */
    startTime?: number;
    duration?: number;
    fromFocus?: readonly [number, number];
    toFocus?: readonly [number, number];
    focus?: readonly [number, number];
  } | null;
  blink?: { enabled: boolean; intervalMs: number; startTime?: number; intervalRangeMs?: number } | null;
  z?: number;
}

interface CharSyncInput {
  time: number;
  desiredChars: Map<string, DesiredCharState>;
  transformationProxies: ProxyRegistry;
  snapshotStore: SnapshotStore;
  shouldCancel: () => boolean;
  skipHardReset: boolean;
  isScrubbing: boolean;
  /** Scene state immediately before a motion boundary, used to rebuild its fade source. */
  resolveStateAtTime?: (time: number) => ReadonlyMap<string, Pick<DesiredCharState, 'model' | 'lifecycleStartTime' | 'motion' | 'expression' | 'lookAt' | 'blink'>>;
  /** Scene frame rate for on-demand curve sampling (ADR-0033). */
  fps?: number;
}

function resolveSeekExpression(expression: DesiredCharState['expression'], sceneTime: number): Live2DSeekExpressionState {
  const startTime = expression?.time;
  return {
    key: expression?.key ?? null,
    elapsedSeconds: typeof startTime === 'number' && Number.isFinite(startTime)
      ? Math.max(0, sceneTime - startTime)
      : Number.POSITIVE_INFINITY,
  };
}

type CurveMotion = Extract<CharacterMotionOutput, { kind: 'custom' }>;

function inFade(curve: CurveMotion, offset: number): boolean {
  return offset >= 0 && (offset < curve.fadeInSeconds
    || curve.tracks.some(track => offset < (track.fadeInSeconds ?? curve.fadeInSeconds)));
}

interface Live2DMuscle {
  listCharacters(): string[];
  hasCharacter(id: string): boolean;
  getCharacterInfo?(id: string): CharacterInfo | null;
  getIdleSnapshot?(id: string): ModelSnapshot | undefined;
  deferSeekGeometry?(id: string): ((commit: boolean) => void) | undefined;
  applySnapshot(id: string, snap: ModelSnapshot): void;
  captureSnapshot(id: string): ModelSnapshot | null;
  restoreSeekState?(id: string, input: CharacterSeekRestoreInput): Promise<unknown>;
  playMotion(
    id: string,
    key: string,
    priority: number,
    offset: number,
    time: number,
    skipHardReset: boolean,
    handoffSnapshot?: ModelSnapshot | null,
  ): void;
  playCustomMotion?(
    id: string,
    motion: Extract<CharacterMotionOutput, { kind: 'custom' }>,
    sceneTime: number,
    handoffSnapshot?: ModelSnapshot | null,
  ): void;
  resetToIdle(id: string): void;
  setExpression(id: string, key: string): void;
  prepareExpressionForSeek?(id: string, key: string | null): void;
  setExpressionForSeek?(
    id: string,
    key: string | null,
    elapsedSeconds: number,
    previousKey?: string | null,
    isCurrent?: () => boolean,
  ): Promise<void>;
  sampleMotion?(id: string, motionKey: string, options: { fps: number; zeroSourceFades?: boolean; skipMissingParameters?: boolean }): Promise<Live2DMotionSamplingResult>;
  lookAt(id: string, x: number, y: number, duration: number, options?: {
    fromX?: number;
    fromY?: number;
    elapsed?: number;
  }): void;
  getPoint?(id: string, pointName: 'head' | 'chest' | 'feet' | 'center'): { x: number; y: number } | null;
  setBlink?(
    id: string,
    enabled: boolean,
    intervalMs: number,
    sceneTimeSeconds?: number,
    startTimeSeconds?: number,
    intervalRangeMs?: number,
  ): void;
  applyProxyTransform: (typeof import('../Live2DManager').live2DManager)['applyProxyTransform'];
  setAutoUpdate(enabled: boolean): void;
  updateAll(dt: number, forceStep: boolean, manualTimeMs?: number): Promise<void>;
  isMotionLoading(): boolean;
  clearAllPendingMotions(): void;
  stopAllMotions(id: string): void;
  getMotionDuration?(id: string, key: string): number;
}

export class CharacterSynchronizer {
  private live2D: Live2DMuscle;

  constructor(live2D: Live2DMuscle) {
    this.live2D = live2D;
  }

  /**
   * Unified character synchronization for seek.
   *
   * Phases:
   *  1. Resolve resource curves and the pose at each active fade boundary.
   *  2. Restore native or legacy state, then apply authored channels.
   *  3. Commit the final visible pose before camera and render consumers.
   *
   * The legacy snapshot motion pre-population and 16ms forward simulation were
   * removed: every desired resource motion resolves to its target offset
   * directly in Phase 2, from the derived curve cache (pure evaluation) or from
   * the SDK fast-forward fallback for permanent misses.
   */
  async syncTo(input: CharSyncInput): Promise<void> {
    const { desiredChars, shouldCancel } = input;

    // Resolve cache-backed resource motions once so the legacy snapshot-forward
    // path can be skipped for characters whose motion is already available as
    // per-frame derived curves (ADR-0033).
    const cachedResourceMotions = new Map<string, CachedResourceMotion>();
    const ensureTargets: Array<{ id: string; source: MotionCurveCacheSource }> = [];
    for (const [id, state] of desiredChars) {
      const motion = state.motion;
      if (!motion || motion.output.kind !== 'resource') continue;
      const entry = this.live2D.getCharacterInfo?.(id);
      if (!entry) continue;
      const cacheKey = {
        adapterId: entry.adapterId,
        modelRuntimePath: entry.modelPath,
        motionKey: motion.output.key,
      };
      const cached = motionCurveCache.get(cacheKey);
      if (cached) {
        cachedResourceMotions.set(id, cached);
        continue;
      }
      // Permanently-rejected keys stay on the SDK path without re-sampling.
      if (motionCurveCache.missReason(cacheKey)) continue;
      const fps = input.fps ?? 60;
      const resourceMotionKey = motion.output.key;
      if (this.live2D.sampleMotion) {
        ensureTargets.push({ id, source: {
          ...cacheKey,
          fps,
          sample: (options) => this.live2D.sampleMotion!(id, resourceMotionKey, options),
        } });
      }
    }

    // Seek-side ensure: a not-yet-sampled but convertible resource motion is
    // sampled once during the seek so the target frame resolves on the shared
    // pure evaluator instead of the SDK fast-forward. Permanently-rejected keys
    // were excluded above, so this never re-attempts a doomed sample and a
    // genuine conversion failure still falls back to the SDK path.
    if (ensureTargets.length > 0) {
      const results = await Promise.allSettled(
        ensureTargets.map(({ source }) => motionCurveCache.ensure(source)),
      );
      if (shouldCancel()) return;
      results.forEach((result, index) => {
        if (result.status === 'fulfilled' && result.value) {
          cachedResourceMotions.set(ensureTargets[index].id, result.value);
        }
      });
    }

    // Report which desired resource motions still fall back to the SDK path so
    // the seek report can explain a non-zero motionStep (ADR-0033).
    for (const [id, state] of desiredChars) {
      const motion = state.motion;
      if (!motion || motion.output.kind !== 'resource') continue;
      if (cachedResourceMotions.has(id)) continue;
      const entry = this.live2D.getCharacterInfo?.(id);
      if (!entry) continue;
      const reason = motionCurveCache.missReason({
        adapterId: entry.adapterId,
        modelRuntimePath: entry.modelPath,
        motionKey: motion.output.key,
      }) ?? 'not-cached';
      seekProfiler.addCacheMiss(motion.output.key, reason);
    }

    // SDK state still advances in order, including the motion-to-expression
    // handoff. Only the final pose needs vertex deformation for anchors/draw.
    const finishes: Array<(commit: boolean) => void> = [];
    let commit = false;
    try {
      for (const id of desiredChars.keys()) {
        const finish = this.live2D.deferSeekGeometry?.(id);
        if (finish) finishes.push(finish);
      }
      await this.restoreAndSync(input, cachedResourceMotions);
      commit = !shouldCancel();
    } finally {
      const start = performance.now();
      for (const finish of finishes) {
        try {
          finish(commit);
        } catch (error) {
          // A failed Core must not leave other models deferring their frames.
          console.error('[Live2D] Failed to commit seek geometry.', error);
        }
      }
      seekProfiler.addTime('state-sync', performance.now() - start);
    }
  }

  private async restoreAndSync(
    input: CharSyncInput,
    cachedResourceMotions: ReadonlyMap<string, CachedResourceMotion>,
  ): Promise<void> {
    const { time, desiredChars, transformationProxies, snapshotStore, shouldCancel, skipHardReset, isScrubbing } = input;
    // ── Phase 1: Snapshot Restore ──
    const snapshotRestoreStart = performance.now();
    const snap = snapshotStore.findBefore(time);
    const customMotionHandoffSnapshots = new Map<string, ModelSnapshot>();
    const directCurveIds = new Set<string>();
    const directOffsetMotions = new Map<string, CachedResourceMotion>();
    const nativeSeekInputs = new Map<string, CharacterSeekRestoreInput>();
    const nativeSeekIds = new Set<string>();
    const pendingSeekExpressions: Array<{
      id: string;
      key: string | null;
      elapsedSeconds: number;
      previousKey?: string | null;
    }> = [];

    for (const [id, state] of desiredChars) {
      const entry = this.live2D.getCharacterInfo?.(id);
      // Inline custom motions and cached Cubism 3+ parameter-only motions
      // belong to the runtime-neutral evaluator. Native restoration accepts
      // resource keys only, so sending an inline motion there would restore
      // an idle pose and skip its curves during the state-sync phase below.
      const cached = cachedResourceMotions.get(id);
      const curve = state.motion?.output.kind === 'custom' ? state.motion.output : cached?.motion;
      if (curve && state.motion && this.live2D.playCustomMotion) {
        const start = state.motion.time ?? time;
        const supportsOffset = entry?.determinism.supportsNativeMotionOffset;
        if (supportsOffset && cached) directOffsetMotions.set(id, cached);
        const idle = supportsOffset ? this.live2D.getIdleSnapshot?.(id) : undefined;
        // A curve takeover restores neutral parameters itself. Applying a
        // seek-time snapshot first is redundant and can contaminate a fade.
        const fading = inFade(curve, time - start);
        if (idle && entry) {
          directCurveIds.add(id);
          const handoff = fading ? await this.resolveHandoff(input, id, state, entry, start) : null;
          if (shouldCancel()) return;
          // A settled curve ignores the source values. Keep the neutral
          // source stable so random seeks don't seed the next fade with them.
          customMotionHandoffSnapshots.set(id, handoff ?? idle);
        } else if (fading) {
          const before = snapshotStore.findBefore(start);
          const candidate = before?.models.get(id);
          if (before && candidate && snapshotBelongsToLifecycle(before.time, candidate, start, state.lifecycleStartTime)) {
            customMotionHandoffSnapshots.set(id, candidate);
          }
        }
        continue;
      }
      if (!entry || !entry.determinism.supportsNativeMotionOffset
        || !this.live2D.restoreSeekState
        || !this.live2D.hasCharacter(id)) {
        continue;
      }
      const motion = state.motion && state.motion.output.kind === 'resource'
        ? {
          key: state.motion.output.key,
          priority: state.motion.priority ?? 3,
          offset: this.getMotionOffset(id, state.motion, time),
          sceneTime: time,
          ...(state.motion.output.fadeInSeconds !== undefined
            ? { fadeInSeconds: state.motion.output.fadeInSeconds }
            : {}),
        }
        : null;
      const focus = state.lookAt
        ? typeof state.lookAt.target === 'string' && state.lookAt.target.trim()
          && Array.isArray(state.lookAt.focus)
          ? state.lookAt.focus as readonly [number, number]
          : resolveLookAtFocus(state.lookAt, this.live2D.getPoint?.bind(this.live2D), id)
        : [0, 0] as const;
      const candidate = snap?.models.get(id);
      nativeSeekInputs.set(id, {
        snapshot: snap && candidate && snapshotBelongsToLifecycle(snap.time, candidate, time, state.lifecycleStartTime)
          ? candidate
          : null,
        handoffSnapshot: motion
          ? await this.resolveHandoff(input, id, state, entry, state.motion?.time ?? time) : null,
        targetSceneTime: time,
        focus,
        motion,
        expression: resolveSeekExpression(state.expression, time),
        isScrubbing,
        preserveMotionForPlayback: !isScrubbing,
        isCurrent: () => !shouldCancel() && this.live2D.hasCharacter(id),
      });
    }

    const restoredSnapshotIds = new Set<string>();
    if (snap) {
      // Only legacy models and curves without a neutral baseline need a
      // seek-time snapshot. Native offsets receive their own input above.
      for (const [id, modelSnap] of snap.models) {
        if (nativeSeekInputs.has(id) || directCurveIds.has(id)) continue;
        const state = desiredChars.get(id);
        if (!state) continue;
        const belongsToCurrentLifecycle = snapshotBelongsToLifecycle(
          snap.time,
          modelSnap,
          time,
          state.lifecycleStartTime,
        );
        if (belongsToCurrentLifecycle && this.live2D.hasCharacter(id)) {
          this.live2D.applySnapshot(id, modelSnap);
          restoredSnapshotIds.add(id);
        }
      }
    }

    seekProfiler.addTime('snapshot-restore', performance.now() - snapshotRestoreStart);
    const nativeRestoreStart = performance.now();

    // Native offsets restore the motion queue for subsequent playback.
    for (const [id, restoreInput] of nativeSeekInputs) {
      if (shouldCancel()) return;
      await this.live2D.restoreSeekState?.(id, restoreInput);
      nativeSeekIds.add(id);
      if (shouldCancel()) {
        seekProfiler.addTime('native-restore', performance.now() - nativeRestoreStart);
        return;
      }
    }
    seekProfiler.addTime('native-restore', performance.now() - nativeRestoreStart);

    // Native Cubism 5 restore touches the model internals only. Timeline-owned
    // transforms, especially entrance opacity proxies, must remain authoritative
    // after restore so playback can continue fading from the seeked frame.
    for (const id of nativeSeekIds) {
      const proxy = transformationProxies.get(id);
      if (proxy && this.live2D.hasCharacter(id)) {
        this.live2D.applyProxyTransform(id, proxy);
      }
    }

    // ── Phase 3: State Sync [Strictly Synchronous] ──
    const stateSyncStart = performance.now();
    if (shouldCancel()) return;
    // Reset opacities of transformation proxies whose characters are no longer in the desired state
    transformationProxies.forEach((proxy, id) => {
      if (shouldCancel()) return;
      if (!desiredChars.has(id)) {
        proxy.opacity = 0;
      }
      if (this.live2D.hasCharacter(id)) {
        this.live2D.applyProxyTransform(id, proxy);
      }
    });

    for (const [id, state] of desiredChars) {
      if (shouldCancel()) return;
      if (this.live2D.hasCharacter(id)) {
        const expressionKey = state.expression?.key ?? null;
        if (!nativeSeekIds.has(id)) {
          this.live2D.prepareExpressionForSeek?.(id, expressionKey);
        }
        if (state.motion) {
          const offset = this.getMotionOffset(id, state.motion, time);
          if (!nativeSeekIds.has(id)) {
            this.playDesiredMotion(
              id,
              state.motion,
              offset,
              time,
              skipHardReset || isScrubbing,
              customMotionHandoffSnapshots.get(id),
              directOffsetMotions.get(id),
            );
          }
        } else if (!isScrubbing) {
          if (!nativeSeekIds.has(id)) this.live2D.resetToIdle(id);
        } else {
          if (!nativeSeekIds.has(id)) {
            this.live2D.stopAllMotions(id);
            if (!restoredSnapshotIds.has(id)) {
              this.live2D.resetToIdle(id);
            }
          }
        }
        if (!nativeSeekIds.has(id)) {
          // Expressions fade in from their start scene time with the SDK
          // fade-in window. Seek reconstruction passes the real elapsed time
          // so the seeked frame shows the fade-in progress (previous pose at
          // the expression's first frame, partial blend inside the window),
          // matching how motion seeks resume in-flight fades (ADR-0029).
          // States without a recorded start time (hand-built/legacy) keep the
          // full latch so they always resolve to the final expression.
          const expressionTime = state.expression?.time;
          const elapsedSeconds = typeof expressionTime === 'number' && Number.isFinite(expressionTime)
            ? Math.max(0, time - expressionTime)
            : Number.POSITIVE_INFINITY;
          if (this.live2D.setExpressionForSeek) {
            pendingSeekExpressions.push({
              id,
              key: expressionKey,
              elapsedSeconds,
              previousKey: state.expression?.previousKey,
            });
          } else if (state.expression) {
            this.live2D.setExpression(id, expressionKey!);
          } else {
            this.live2D.setExpression(id, '');
          }
        }
        // bind keeps Live2DManager.getPoint's `this` intact when the lookup
        // closure invokes it; a bare extraction would crash on `this.characters`.
        const lookup = this.live2D.getPoint?.bind(this.live2D);
        if (!state.lookAt) {
          this.live2D.lookAt(id, 0, 0, 0);
        } else {
          const isTargetFollow = typeof state.lookAt.target === 'string' && state.lookAt.target.trim();
          const targetFollowFocus = isTargetFollow && Array.isArray(state.lookAt.focus)
            ? state.lookAt.focus
            : null;
          if (targetFollowFocus) {
            // Target-follow gaze is resolved continuously by RuntimeSceneState;
            // a seek must freeze exactly on that frame's target direction.
            this.live2D.lookAt(id, targetFollowFocus[0], targetFollowFocus[1], 0);
          } else {
            const toFocus = Array.isArray(state.lookAt.toFocus)
              ? state.lookAt.toFocus
              : resolveLookAtFocus(state.lookAt, lookup, id);
            const startTime = state.lookAt.startTime;
            const duration = state.lookAt.duration;
            if (typeof startTime !== 'number' || typeof duration !== 'number') {
              // Hand-built/legacy desired states carry no transition metadata:
              // fall back to the previous absolute seek behavior.
              this.live2D.lookAt(id, toFocus[0], toFocus[1], 0);
            } else {
              const elapsed = Math.max(0, time - startTime);
              const remaining = Math.max(0, duration - elapsed);
              if (remaining <= 0) {
                this.live2D.lookAt(id, toFocus[0], toFocus[1], 0);
              } else {
                const fromFocus = Array.isArray(state.lookAt.fromFocus)
                  ? state.lookAt.fromFocus
                  : [0, 0] as const;
                this.live2D.lookAt(
                  id,
                  toFocus[0],
                  toFocus[1],
                  duration,
                  {
                    fromX: fromFocus[0],
                    fromY: fromFocus[1],
                    elapsed,
                  },
                );
              }
            }
          }
        }
        if (state.blink) {
          if (state.blink.intervalRangeMs !== undefined) {
            this.live2D.setBlink?.(
              id,
              state.blink.enabled,
              state.blink.intervalMs,
              time,
              state.blink.startTime,
              state.blink.intervalRangeMs,
            );
          } else {
            this.live2D.setBlink?.(
              id,
              state.blink.enabled,
              state.blink.intervalMs,
              time,
              state.blink.startTime,
            );
          }
        } else {
          this.live2D.setBlink?.(id, false, 4000, time, 0);
        }

        // Sync proxy state
        const proxy = transformationProxies.get(id);
        if (proxy) {
          if (state.position !== undefined) {
            proxy.x = state.position[0] * STAGE_WIDTH;
            proxy.y = state.position[1] * STAGE_HEIGHT;
          }
          if (state.scale !== undefined) proxy.scale = state.scale;
          if (state.rotation !== undefined) proxy.rotation = state.rotation;
          if (state.opacity !== undefined) proxy.opacity = state.opacity;
          if (state.z !== undefined) proxy.z = state.z;
          this.live2D.applyProxyTransform(id, proxy);
        }
      }
    }

    // ── Post-sync Flush ──
    // Seek/scrub synchronization must resolve queued motion commands for the
    // target frame before the expression overlay is applied. Advancing here
    // would visibly step a paused seek.
    if (shouldCancel()) return;
    await this.live2D.updateAll(0, true, time * 1000);
    if (shouldCancel()) return;
    for (const expression of pendingSeekExpressions) {
      await this.live2D.setExpressionForSeek?.(
        expression.id,
        expression.key,
        // The SDK expression pipeline is a point-in-time latch seeded at its
        // start time: passing the scene elapsed lets the fade weight be
        // reconstructed at the seeked position (first frame keeps the previous
        // pose, the window blends, past the window latches fully), while
        // playback continues the fade from that very progress.
        expression.elapsedSeconds,
        expression.previousKey,
        () => !shouldCancel() && this.live2D.hasCharacter(expression.id),
      );
      if (shouldCancel()) return;
    }
    seekProfiler.addTime('state-sync', performance.now() - stateSyncStart);
    this.live2D.setAutoUpdate(false);
  }

  /**
   * Rebuild only the poses needed at a transition. Walk backwards through
   * overlapping fades, then evaluate each predecessor once at its end time.
   * A settled curve has no dependency on an earlier pose. No timeline stepping
   * or background model is required for a cold seek.
   */
  private async resolveHandoff(
    input: CharSyncInput,
    id: string,
    current: DesiredCharState,
    entry: CharacterInfo,
    start: number,
  ): Promise<ModelSnapshot | null> {
    const { snapshotStore, resolveStateAtTime, shouldCancel } = input;
    const steps: Array<CharacterSeekRestoreInput & { blink: DesiredCharState['blink'] }> = [];
    let handoff: ModelSnapshot | null = null;
    const isCurrent = () => !shouldCancel() && this.live2D.hasCharacter(id);
    while (Number.isFinite(start) && isCurrent()) {
      const before = snapshotStore.findBefore(start);
      const candidate = before?.models.get(id);
      if (before && candidate && snapshotBelongsToLifecycle(before.time, candidate, start, current.lifecycleStartTime)
        && (candidate.motion?.startTime === undefined || candidate.motion.startTime < start - 1e-6)
        && (before.time >= start - 1e-6 || !resolveStateAtTime)) {
        handoff = candidate;
        break;
      }
      if (!resolveStateAtTime || !this.live2D.restoreSeekState
        || start <= (current.lifecycleStartTime ?? 0) + 1e-6) break;
      const previous = resolveStateAtTime(start - 1e-6).get(id);
      if (!previous || previous.model !== current.model || previous.lifecycleStartTime !== current.lifecycleStartTime) break;
      const channels = {
        targetSceneTime: start,
        expression: resolveSeekExpression(previous.expression, start),
        focus: previous.lookAt?.focus,
        blink: previous.blink,
        isScrubbing: true,
        isCurrent,
      };
      const motion = previous.motion;
      if (!motion) {
        if (previous.expression?.key || previous.lookAt || previous.blink?.enabled) steps.push(channels);
        break;
      }
      const from = motion.time;
      if (from === undefined || !(from < start - 1e-6)) break;
      const output = motion.output;
      const curve = output.kind === 'custom' ? output : motionCurveCache.get({
        adapterId: entry.adapterId, modelRuntimePath: entry.modelPath, motionKey: output.key,
      })?.motion;
      const offset = start - from;
      steps.push({
        ...channels,
        ...(curve ? { boundaryCurve: { motion: curve, startTime: from } } : {}),
        motion: !curve && output.kind === 'resource' ? {
          key: output.key, priority: motion.priority ?? 3, offset, sceneTime: start,
          ...(output.fadeInSeconds !== undefined ? { fadeInSeconds: output.fadeInSeconds } : {}),
        } : null,
      });
      if (curve ? !inFade(curve, offset) : offset >= (output.fadeInSeconds ?? 0)) break;
      start = from;
    }
    for (const { blink, ...step } of steps.reverse()) {
      if (!isCurrent()) return null;
      this.live2D.setBlink?.(id, blink?.enabled ?? false, blink?.intervalMs ?? 4000,
        step.targetSceneTime, blink?.startTime ?? 0, blink?.intervalRangeMs ?? 0);
      await this.live2D.restoreSeekState!(id, { ...step, snapshot: handoff, handoffSnapshot: handoff });
      if (!isCurrent()) return null;
      handoff = this.live2D.captureSnapshot(id);
    }
    return handoff;
  }

  private getMotionOffset(
    _id: string,
    motion: NonNullable<DesiredCharState['motion']>,
    time: number,
  ): number {
    // v3 motions are single-shot: seek offsets are not wrapped by any loop or
    // runtime duration (ADR-0029). The SDK motion holds its tail pose instead
    // of auto-replaying.
    return Math.max(0, time - motion.time!);
  }

  private playDesiredMotion(
    id: string,
    motion: NonNullable<DesiredCharState['motion']>,
    offset: number,
    time: number,
    skipHardReset: boolean,
    handoffSnapshot?: ModelSnapshot,
    cachedResourceMotion?: CachedResourceMotion,
  ): void {
    if (motion.output.kind === 'custom') {
      if (this.live2D.playCustomMotion) {
        this.live2D.playCustomMotion(id, motion.output, time - offset, handoffSnapshot);
        return;
      }
      return;
    }
    if (cachedResourceMotion && this.live2D.playCustomMotion) {
      this.live2D.playCustomMotion(
        id,
        cachedResourceMotion.motion,
        time - offset,
        handoffSnapshot,
      );
      return;
    }
    if (handoffSnapshot) {
      this.live2D.playMotion(id, motion.output.key, motion.priority ?? 3, offset, time, skipHardReset, handoffSnapshot);
    } else {
      this.live2D.playMotion(id, motion.output.key, motion.priority ?? 3, offset, time, skipHardReset);
    }
  }
}
