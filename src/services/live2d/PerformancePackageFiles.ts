import { parseCubism3MotionBuffer } from '../../engine/live2d/cubism3MotionParser';
import { normalizeCubism3ExpressionBlend, normalizeCubism3ExpressionJson } from '../../engine/live2d/cubism3ExpressionBlend';
import { readLive2DPerformanceFileMetadata } from './Live2DPerformanceFileMetadata';
import type { Live2DPerformanceFileMetadata } from './Live2DPerformanceSources';
import { packageRecord, type PerformanceKind } from './PerformancePackage';

export interface PreparedPackageFile {
  readonly metadata: Live2DPerformanceFileMetadata;
  readonly text: string;
  readonly bytes: Uint8Array;
  readonly normalized: boolean;
}

export async function performanceFileDigest(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer))].map(value => value.toString(16).padStart(2, '0')).join('');
}

export function preparePackageFile(input: Uint8Array | string, kind: PerformanceKind, reference: string): PreparedPackageFile {
  const originalBytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const originalText = typeof input === 'string' ? input : new TextDecoder().decode(input);
  const metadata = readLive2DPerformanceFileMetadata(originalText, kind, { kind: 'file', reference, resolvedPath: reference });
  if (metadata.format === 'cubism3-motion') {
    parseCubism3MotionBuffer(new TextEncoder().encode(originalText).buffer);
  } else if (kind === 'expression') {
    const json = packageRecord(JSON.parse(originalText));
    const modern = metadata.format === 'cubism3-expression';
    const parameters: unknown = (modern ? json.Parameters : json.params) ?? [];
    if (!Array.isArray(parameters)) throw new Error('Expression parameters must be an array');
    for (const raw of parameters) {
      const parameter = packageRecord(raw);
      const value = modern ? parameter.Value : parameter.val;
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid expression parameter value');
      if (modern) {
        normalizeCubism3ExpressionBlend(parameter.Blend);
      } else {
        const blend = parameter.calc;
        if (blend !== undefined && !['add', 'mult', 'set'].includes(String(blend))) throw new Error('Invalid expression blend');
      }
    }
    if (modern) {
      const { json: normalizedJson, changed } = normalizeCubism3ExpressionJson(json);
      if (changed) {
        const normalizedText = `${JSON.stringify(normalizedJson, null, 2)}\n`;
        return {
          metadata,
          text: normalizedText,
          bytes: new TextEncoder().encode(normalizedText),
          normalized: true,
        };
      }
    }
  }
  return { metadata, text: originalText, bytes: originalBytes, normalized: false };
}

export function inspectPackageFile(text: string, kind: PerformanceKind, reference: string): Live2DPerformanceFileMetadata {
  return preparePackageFile(text, kind, reference).metadata;
}
