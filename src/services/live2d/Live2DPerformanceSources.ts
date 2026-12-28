import type { Live2DRuntimeFamily } from '../collaboration/assets/Live2DModelEntry';

/** SDK keys are opaque: slashes are part of the key, never ownership metadata. */
export interface Live2DPerformanceIdentity {
  readonly model: string;
  readonly kind: 'motion' | 'expression';
  readonly key: string;
}

export interface Live2DCompositionMember {
  readonly model: string;
  readonly slot: 'modelRelativePath' | 'subModels';
  readonly index?: number;
  readonly declaredPath: string;
}

export interface Live2DPerformanceModelSource {
  readonly model: string;
  readonly resolvedPath: string;
  readonly runtimeFamily: Live2DRuntimeFamily;
  /** Includes original WMDL membership settings and vendor extension fields. */
  readonly declaration: Readonly<Record<string, unknown>>;
  /** Outer to inner membership, including repeated occurrences of a model. */
  readonly composition: readonly Live2DCompositionMember[];
}

export interface Live2DDeclaredFile {
  /** Exact spelling from the model declaration. */
  readonly path: string;
  /** Stable reference relative to the declaring model, including @mount. */
  readonly reference: string;
}

export interface Live2DPerformanceFileMetadata {
  readonly source: {
    readonly kind: 'file';
    readonly reference: string;
    readonly resolvedPath: string;
  };
  readonly format: 'cubism2-motion' | 'cubism3-motion' | 'cubism2-expression' | 'cubism3-expression';
  readonly durationSeconds?: number;
  readonly parameterIds: readonly string[];
  readonly fadeInSeconds?: number;
  readonly fadeOutSeconds?: number;
}

export interface Live2DPerformanceDeclaration {
  readonly source: {
    readonly kind: 'model';
    readonly model: string;
    readonly pointer: string;
  };
  /** Vendor fields are retained separately from file-derived metadata. */
  readonly raw: Readonly<Record<string, unknown>>;
  readonly file?: Live2DDeclaredFile;
  readonly sound?: Live2DDeclaredFile;
  readonly fadeInSeconds?: number;
  readonly fadeOutSeconds?: number;
  /** Absent unless explicitly requested; listing never reads motion files. */
  readonly metadata?: Live2DPerformanceFileMetadata;
}

export interface Live2DPerformanceSource {
  readonly identity: Live2DPerformanceIdentity;
  readonly modelSource: Live2DPerformanceModelSource;
  /** A Motion group stays one selection, with all of its declarations. */
  readonly declarations: readonly Live2DPerformanceDeclaration[];
}

export interface Live2DPerformanceReadDiagnostic {
  readonly stage: 'resolve' | 'read' | 'parse' | 'declaration' | 'metadata';
  readonly model: string;
  readonly resolvedPath?: string;
  readonly reference?: string;
  readonly resource?: Live2DPerformanceIdentity;
  readonly composition: readonly Live2DCompositionMember[];
  readonly message: string;
}

interface Live2DPerformanceReadData {
  readonly models: readonly Live2DPerformanceModelSource[];
  readonly entries: readonly Live2DPerformanceSource[];
  readonly diagnostics: readonly Live2DPerformanceReadDiagnostic[];
}

export type Live2DPerformanceReadResult = Live2DPerformanceReadData & (
  | { readonly status: 'unconfigured'; readonly model: null }
  | { readonly status: 'ready' | 'failed'; readonly model: string }
);
