import { parseCubism3MotionBuffer } from '../../engine/live2d/cubism3MotionParser';
import { readLive2DPerformanceFileMetadata } from './Live2DPerformanceFileMetadata';
import { packageRecord, type PerformanceKind } from './PerformancePackage';

export async function performanceFileDigest(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer))].map(value => value.toString(16).padStart(2, '0')).join('');
}

export function inspectPackageFile(text: string, kind: PerformanceKind, reference: string) {
  const metadata = readLive2DPerformanceFileMetadata(text, kind, { kind: 'file', reference, resolvedPath: reference });
  if (metadata.format === 'cubism3-motion') {
    parseCubism3MotionBuffer(new TextEncoder().encode(text).buffer);
  } else if (kind === 'expression') {
    const json = packageRecord(JSON.parse(text));
    const modern = metadata.format === 'cubism3-expression';
    const parameters: unknown = (modern ? json.Parameters : json.params) ?? [];
    if (!Array.isArray(parameters)) throw new Error('Expression parameters must be an array');
    for (const raw of parameters) {
      const parameter = packageRecord(raw);
      const value = modern ? parameter.Value : parameter.val;
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid expression parameter value');
      const blend = modern ? parameter.Blend : parameter.calc;
      if (blend !== undefined && !(modern ? ['Add', 'Multiply', 'Overwrite'] : ['add', 'mult', 'set']).includes(String(blend))) throw new Error('Invalid expression blend');
    }
  }
  return metadata;
}
