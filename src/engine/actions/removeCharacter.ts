import { live2DManager } from '../Live2DManager';
import { animationDirector } from '../AnimationDirector';
import type { SchedulerContext } from './types';
import type { RuntimeActionContract } from './contracts';

export function scheduleRemoveCharacter(ctx: SchedulerContext, action: RuntimeActionContract<'removeCharacter'>): void {
  const { tl, isReconstructing, transformationProxies } = ctx;
  const { time, params } = action;
  const t = time || 0;

  const at = (fn: () => void) => { tl.to({}, { duration: 0.001, onStart: () => { fn(); } }, t); };

  if (params.exit && params.exit !== 'none') {
    const dur = params.duration ?? params.exitDuration ?? 0.6;
    const preset = params.exit === 'fade' ? 'fadeOut' : params.exit;
    const exitTimeline = animationDirector.characterExit(
      params.id,
      preset,
      dur,
      params.exitEase ?? 'power2.in',
      transformationProxies.get(params.id),
    );

    const available = (ctx.nextCharacterEntrance ?? Infinity) - t;
    if (available < exitTimeline.duration()) {
      // Play only the original prefix. Shortening the exit itself would
      // accelerate its ease and run the removal callback on the replacement.
      exitTimeline.pause();
      exitTimeline.parent?.remove(exitTimeline);
      if (available > 0) tl.add(exitTimeline.tweenFromTo(0, available), t);
      return;
    }

    // The exit animation must be a child of ScriptEngine's master timeline.
    // Creating it from an onStart callback would detach it from pause/seek/export
    // and could remove the model before the visual transition completed.
    tl.add(exitTimeline, t);
    return;
  }

  at(() => {
    if (isReconstructing() || ctx.isCharacterTimeRestored?.(t)) return;
    live2DManager.removeCharacter(params.id);
  });
}
