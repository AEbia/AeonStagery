import { STAGE_WIDTH, STAGE_HEIGHT } from '../StageDimensions';
import { live2DManager } from '../Live2DManager';
import { animationDirector } from '../AnimationDirector';
import { resolveVec2 } from '../utils/math';
import { getLogger } from '../Logger';
import type { SchedulerContext } from './types';
import type { RuntimeActionContract } from './contracts';

const logger = getLogger('AddCharacterAction');

export function scheduleAddCharacter(ctx: SchedulerContext, action: RuntimeActionContract<'addCharacter'>): void {
  const { tl, resolvePath, resolvePathAsync, transformationProxies } = ctx;
  const { time, params } = action;
  const t = time || 0;

  // A missing or unresolvable model resource is a SCRIPT-level defect (an empty
  // path the prepared scene unwrapped from an unavailable reference). Mirror the
  // seek-time Maginot line: leave the character off stage instead of throwing.
  // A throw here surfaces inside a GSAP onStart callback as an unhandled
  // rejection and, via the collaboration apply path, would be misread as a sync
  // failure even though the connection and the rest of the scene are healthy.
  const modelPath = typeof params.model === 'string' ? params.model : '';
  const model = modelPath.trim();
  if (!model) {
    logger.warn(`Character "${params.id}" has no model resource; leaving it off stage. Choose a Live2D model to restore it.`);
    return;
  }

  const hasEntrance = params.enter !== 'none' && (
    Boolean(params.enter) ||
    params.duration !== undefined ||
    params.enterDuration !== undefined
  );
  const targetOpacity = params.opacity ?? 1;
  const initialOpacity = hasEntrance ? 0 : targetOpacity;
  const proxy = transformationProxies.get(params.id);

  if (proxy) {
    const initVals: gsap.TweenVars = {};
    if (params.position) {
      const pos = resolveVec2(params.position);
      initVals.x = pos.x * STAGE_WIDTH; initVals.y = pos.y * STAGE_HEIGHT;
    }
    if (params.scale !== undefined) initVals.scale = params.scale;
    if (params.rotation !== undefined) initVals.rotation = params.rotation;
    initVals.opacity = hasEntrance ? 0 : targetOpacity;
    if (params.z !== undefined) initVals.z = params.z;
    
    // Use tl.set to ensure GSAP registers these values even when seek() suppresses events
    tl.set(proxy, initVals, t);
  }

  const at = (fn: () => void | Promise<void>) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };

  at(async () => {
    if (ctx.isReconstructing() || ctx.isCharacterTimeRestored?.(t)) return;
    const getFrame = ctx.getPlaybackState;
    const seekVersion = ctx.getSeekVersion?.();
    // Retire the outgoing model before yielding. Same-tick cues and snapshots
    // must never see it, even if the incoming resource has the same path.
    if (getFrame && live2DManager.hasCharacter(params.id)) live2DManager.removeCharacter(params.id);
    let nextModelPath: string;
    try {
      nextModelPath = resolvePathAsync ? await resolvePathAsync(modelPath) : resolvePath(modelPath);
    } catch (error) {
      logger.warn(`Character "${params.id}" model "${model}" could not be resolved; leaving it off stage: ${String(error)}`);
      return;
    }
    if (ctx.getSeekVersion?.() !== seekVersion || (getFrame && getFrame()?.characters.get(params.id)?.config !== params)) return;
    const currentEntry = !getFrame && live2DManager.getCharacterInfo(params.id);
    if (currentEntry) {
      if (currentEntry.modelPath !== nextModelPath) {
        live2DManager.removeCharacter(params.id);
      } else {
        // If it's already loaded, ensure we apply the proxy transform immediately
        if (proxy) live2DManager.applyProxyTransform(params.id, proxy);
        return;
      }
    }

    await live2DManager.addCharacter(params.id, nextModelPath, {
      position: params.position, scale: params.scale, rotation: params.rotation,
      opacity: initialOpacity, flipX: params.flipX, zIndex: params.zIndex,
    }, typeof params.sourceModel === 'string' ? params.sourceModel : modelPath, getFrame && (() => ctx.getSeekVersion?.() === seekVersion && applyEntranceState(ctx, params)));

    if (proxy && !getFrame) {
      live2DManager.applyProxyTransform(params.id, proxy);
    }
  });

  if (hasEntrance) {
    const proxy = transformationProxies.get(params.id);
    const dur = params.duration ?? params.enterDuration ?? 0.6;
    const preset = params.enter === 'fade' ? 'fadeIn' : params.enter || 'fadeIn';
    const entranceTl = animationDirector.characterEnter(params.id, preset, dur, params.enterEase, proxy, targetOpacity);
    tl.add(entranceTl, t);
  }
}

/** Bind only the performance active when this entrance finishes loading. */
function applyEntranceState(
  ctx: SchedulerContext,
  params: RuntimeActionContract<'addCharacter'>['params'],
): boolean {
  const frame = ctx.getPlaybackState?.();
  const state = frame?.characters.get(params.id);
  if (!frame || state?.config !== params) return false;
  const now = ctx.tl.time();
  const { motion, expression, blink, lookAt } = state;
  if (motion?.output.kind === 'custom') {
    live2DManager.playCustomMotion(params.id, motion.output, motion.time);
  } else if (motion?.output.kind === 'resource') {
    live2DManager.playMotion(params.id, motion.output.key, motion.priority, Math.max(0, now - motion.time), now);
  }
  if (expression) {
    void live2DManager.setExpressionForSeek(params.id, expression.key ?? null,
      Math.max(0, now - expression.time), expression.previousKey);
  }
  if (blink) {
    live2DManager.setBlink(params.id, blink.enabled, blink.intervalMs, now, blink.startTime, blink.intervalRangeMs ?? 0);
  }
  if (typeof lookAt?.target === 'string' && lookAt.target.trim()) {
    live2DManager.lookAt(params.id, ...lookAt.focus, 0);
  } else if (lookAt) {
    live2DManager.lookAt(params.id, ...lookAt.toFocus, lookAt.duration, {
      fromX: lookAt.fromFocus[0], fromY: lookAt.fromFocus[1], elapsed: Math.max(0, now - lookAt.startTime),
    });
  }
  live2DManager.reconcileRimLights(frame.rimLights, 'playback');
  return true;
}
