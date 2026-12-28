import { live2DManager } from '../Live2DManager';
import {
  resolveBlinkIntervalMilliseconds,
  resolveBlinkIntervalRangeMilliseconds,
} from '../RuntimeSceneState';
import { resolveLookAtFocus, type LookAtPointLookup } from '../lookAtFocus';
import type { CharacterMotionOutput } from '../../api/types/semantic-scene';
import type { SchedulerContext } from './types';
import type { RuntimeActionContract } from './contracts';

function canDispatchPerformance(ctx: SchedulerContext, id: string, time: number): boolean {
  // During a timeline load the mount callback applies the complete active
  // performance. Don't queue individual cues or snapshot a partial pose.
  return !ctx.isReconstructing() && !ctx.isCharacterTimeRestored?.(time)
    && (!ctx.getPlaybackState || live2DManager.hasCharacter(id));
}

function resolveLookAtPointLookup(): LookAtPointLookup | undefined {
  return typeof live2DManager.getPoint === 'function'
    ? (id, part) => live2DManager.getPoint(id, part)
    : undefined;
}

export function scheduleCharacterLookAt(ctx: SchedulerContext, action: RuntimeActionContract<'characterLookAt'>): void {
  const { tl } = ctx;
  const { time, params } = action;
  const t = time || 0;

  const at = (fn: () => void) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };
  at(() => {
    if (!canDispatchPerformance(ctx, params.id, t)) return;
    const [focusX, focusY] = resolveLookAtFocus(params, resolveLookAtPointLookup(), params.id);
    live2DManager.lookAt(params.id, focusX, focusY, params.duration ?? 0.5);
  });
}

export function scheduleCharacterBlink(ctx: SchedulerContext, action: RuntimeActionContract<'characterBlink'>): void {
  const { tl } = ctx;
  const { time, params } = action;
  const t = time || 0;

  const at = (fn: () => void) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };
  at(() => {
    if (!canDispatchPerformance(ctx, params.id, t)) return;
    const hasRange = typeof params.intervalRange === 'number' && Number.isFinite(params.intervalRange);
    if (hasRange) {
      live2DManager.setBlink(
        params.id,
        params.enabled ?? true,
        resolveBlinkIntervalMilliseconds(params),
        t,
        t,
        resolveBlinkIntervalRangeMilliseconds(params),
      );
    } else {
      live2DManager.setBlink(
        params.id,
        params.enabled ?? true,
        resolveBlinkIntervalMilliseconds(params),
      );
    }
  });
}

export function schedulePlayMotion(ctx: SchedulerContext, action: RuntimeActionContract<'playMotion'>): void {
  const { tl, takeSnapshot } = ctx;
  const { time, params } = action;
  const t = time || 0;
  const id = resolveRequiredString(params.id);
  const customMotion = resolveCustomMotion(params.motion);
  const motionKey = resolveMotionKey(params.motion);
  if (!id || (!customMotion && !motionKey)) return;

  const at = (fn: () => void) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };
  at(() => {
    if (!canDispatchPerformance(ctx, id, t)) return;
    const currentTime = tl.time();
    if (customMotion) {
      live2DManager.playCustomMotion(id, customMotion, t);
    } else {
      live2DManager.playMotion(id, motionKey, params.priority ?? 3, Math.max(0, currentTime - t), currentTime);
    }
    takeSnapshot(currentTime);
  });
}

function resolveMotionKey(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const candidate = value as { kind?: unknown; key?: unknown };
    if (candidate.kind === 'resource' && typeof candidate.key === 'string') return candidate.key;
    return '';
  }
  return '';
}

function resolveCustomMotion(value: unknown): Extract<CharacterMotionOutput, { kind: 'custom' }> | null {
  if (value && typeof value === 'object') {
    const candidate = value as { kind?: unknown };
    if (candidate.kind === 'custom') return value as Extract<CharacterMotionOutput, { kind: 'custom' }>;
  }
  return null;
}

function resolveRequiredString(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : '';
}

export function scheduleSetExpression(ctx: SchedulerContext, action: RuntimeActionContract<'setExpression'>): void {
  const { tl } = ctx;
  const { time, params } = action;
  const t = time || 0;
  const id = resolveRequiredString(params.id);
  if (!id) return;

  const at = (fn: () => void) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };
  at(() => {
    if (!canDispatchPerformance(ctx, id, t)) return;
    live2DManager.setExpression(id, params.expression ?? null);
  });
}

export function scheduleSetCharacterRimLight(ctx: SchedulerContext, action: RuntimeActionContract<'setCharacterRimLight'>): void {
  // The master timeline samples fades and finite modulation every frame.
  if (ctx.getPlaybackState) return;
  const { tl } = ctx;
  const { time, params } = action;
  const t = time || 0;

  const at = (fn: () => void) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };
  at(() => { 
    if (params.mode === 'reset') {
      const baseline = ctx.getRimLightBaseline?.(params.id);
      if (baseline) {
        live2DManager.resetRimLight(params.id, params.duration ?? 0.4, baseline);
      } else {
        live2DManager.resetRimLight(params.id, params.duration ?? 0.4);
      }
      return;
    }

    live2DManager.setRimLight(
      params.id, 
      params.color ?? '#ffffff', 
      params.intensity ?? 1.0, 
      params.thickness ?? 6, 
      params.angle ?? 45, 
      params.softness ?? 2,
      params.duration ?? 0
    ); 
  });
}
