export type Cubism3ExpressionBlend = 'Add' | 'Multiply' | 'Overwrite';
type UnityCubismExpressionBlendCode = 0 | 1 | 2;

export interface Cubism3ExpressionBlendNormalizationOptions {
  readonly allowNumericBlend?: boolean;
}

/**
 * Unity Cubism SDK's `CubismParameterBlendMode` enum order.
 * Unpacked Unity expression JSON files frequently preserve these integers
 * instead of converting them to Cubism 3 string blend names.
 */
const UNITY_CUBISM_EXPRESSION_BLENDS: Readonly<Record<UnityCubismExpressionBlendCode, Cubism3ExpressionBlend>> = {
  0: 'Overwrite',
  1: 'Add',
  2: 'Multiply',
};

let numericBlendAutoConvertEnabled = true;

export function isCubism3NumericExpressionBlendEnabled(): boolean {
  return numericBlendAutoConvertEnabled;
}

export function setCubism3NumericExpressionBlendEnabled(enabled: boolean): void {
  numericBlendAutoConvertEnabled = enabled;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveUnityCubismExpressionBlend(value: unknown): Cubism3ExpressionBlend | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(UNITY_CUBISM_EXPRESSION_BLENDS, value)) return undefined;
  return UNITY_CUBISM_EXPRESSION_BLENDS[value as UnityCubismExpressionBlendCode];
}

export function normalizeCubism3ExpressionBlend(
  blend: unknown,
  options?: Cubism3ExpressionBlendNormalizationOptions,
): Cubism3ExpressionBlend | undefined {
  if (blend === undefined) return undefined;
  if (blend === 'Add' || blend === 'Multiply' || blend === 'Overwrite') return blend;
  const allowNumeric = options?.allowNumericBlend ?? numericBlendAutoConvertEnabled;
  if (allowNumeric) {
    const converted = resolveUnityCubismExpressionBlend(blend);
    if (converted) return converted;
  }
  throw new Error('Invalid expression blend');
}

export function normalizeCubism3ExpressionJson(
  json: Record<string, unknown>,
  options?: Cubism3ExpressionBlendNormalizationOptions,
): {
  readonly json: Record<string, unknown>;
  readonly changed: boolean;
} {
  const allowNumeric = options?.allowNumericBlend ?? numericBlendAutoConvertEnabled;
  if (!allowNumeric) return { json, changed: false };
  const parameters = json.Parameters;
  if (!Array.isArray(parameters)) return { json, changed: false };
  let changed = false;
  const normalizedParameters = parameters.map((raw) => {
    if (!isRecord(raw)) return raw;
    const converted = resolveUnityCubismExpressionBlend(raw.Blend);
    if (!converted) return raw;
    changed = true;
    return { ...raw, Blend: converted };
  });
  return changed
    ? { json: { ...json, Parameters: normalizedParameters }, changed: true }
    : { json, changed: false };
}

export function normalizeCubism3ExpressionBuffer(
  data: ArrayBuffer,
  options?: Cubism3ExpressionBlendNormalizationOptions,
): ArrayBuffer {
  const allowNumeric = options?.allowNumericBlend ?? numericBlendAutoConvertEnabled;
  if (!allowNumeric) return data;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(data)));
  } catch {
    return data;
  }
  if (!isRecord(parsed)) return data;
  const { json, changed } = normalizeCubism3ExpressionJson(parsed, { allowNumericBlend: true });
  if (!changed) return data;
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
}
