import type { ResourceKind } from './ResourceAuthoringTypes';

/** File names supply only a display name; ownership is never inferred here. */
export function performanceFileKind(path: string): { kind: Extract<ResourceKind, 'live2dMotion' | 'live2dExpression'>; name: string } | undefined {
  const file = path.replace(/\\/g, '/').split('/').at(-1) ?? '';
  const suffix = ['.motion3.json', '.exp3.json', '.exp.json', '.mtn'].find(value => file.toLowerCase().endsWith(value));
  if (!suffix) return undefined;
  return { kind: suffix === '.mtn' || suffix === '.motion3.json' ? 'live2dMotion' : 'live2dExpression', name: file.slice(0, -suffix.length) };
}
