import { parseResourceMotionDuration } from '../io/Live2DResourceMotionDuration';
import type { Live2DPerformanceFileMetadata, Live2DPerformanceIdentity } from './Live2DPerformanceSources';

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid performance JSON object');
  return value as Record<string, unknown>;
}

function fade(value: unknown, scale = 1): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid performance file fade');
  return value / scale;
}

/** Static file inspection, without curve sampling or runtime default synthesis. */
export function readLive2DPerformanceFileMetadata(
  text: string,
  kind: Live2DPerformanceIdentity['kind'],
  source: Live2DPerformanceFileMetadata['source'],
): Live2DPerformanceFileMetadata {
  let format: Live2DPerformanceFileMetadata['format'];
  let parameterIds: string[];
  let fadeInSeconds: number | undefined;
  let fadeOutSeconds: number | undefined;
  const durationSeconds = kind === 'motion' ? parseResourceMotionDuration(text) : undefined;
  if (kind === 'motion' && !text.trimStart().startsWith('{')) {
    format = 'cubism2-motion';
    const fields = Object.fromEntries(text.split(/\r?\n/).flatMap(raw => {
      const line = raw.trim();
      const equal = line.indexOf('=');
      return line && !line.startsWith('#') && equal > 0
        ? [[line.slice(0, equal).trim(), line.slice(equal + 1).trim()]] : [];
    }));
    parameterIds = Object.keys(fields).filter(key => !key.startsWith('$') && !key.startsWith('VISIBLE:'));
    fadeInSeconds = fields.$fadein === undefined ? undefined : fade(Number(fields.$fadein), 1000);
    fadeOutSeconds = fields.$fadeout === undefined ? undefined : fade(Number(fields.$fadeout), 1000);
  } else {
    const json = record(JSON.parse(text) as unknown);
    if (kind === 'motion') {
      format = 'cubism3-motion';
      const meta = record(json.Meta);
      if (!Array.isArray(json.Curves)) throw new Error('Motion3 Curves must be an array');
      parameterIds = json.Curves.flatMap((value: unknown) => {
        const curve = record(value);
        return curve.Target === 'Parameter' && typeof curve.Id === 'string' ? [curve.Id] : [];
      });
      fadeInSeconds = fade(meta.FadeInTime);
      fadeOutSeconds = fade(meta.FadeOutTime);
    } else {
      const modern = json.Parameters !== undefined || json.Type === 'Live2D Expression';
      format = modern ? 'cubism3-expression' : 'cubism2-expression';
      // Default expressions can omit their parameter list or store it as null.
      const parameters = (modern ? json.Parameters : json.params) ?? [];
      if (!Array.isArray(parameters)) throw new Error('Expression parameters must be an array');
      parameterIds = parameters.map((value: unknown) => {
        const parameter = record(value);
        const id = modern ? parameter.Id : parameter.id;
        if (typeof id !== 'string') throw new Error('Missing expression parameter ID');
        return id;
      });
      fadeInSeconds = fade(modern ? json.FadeInTime : json.fade_in, modern ? 1 : 1000);
      fadeOutSeconds = fade(modern ? json.FadeOutTime : json.fade_out, modern ? 1 : 1000);
    }
  }
  return {
    source, format, parameterIds: [...new Set(parameterIds)],
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(fadeInSeconds !== undefined ? { fadeInSeconds } : {}),
    ...(fadeOutSeconds !== undefined ? { fadeOutSeconds } : {}),
  };
}
