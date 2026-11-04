import { describeLive2DModelEntrypoint } from '../collaboration/assets/Live2DModelEntry';
import type { IFileAccess } from '../io/IFileAccess';
import { ProjectPathResolver } from '../io/ProjectPathResolver';
import { readLive2DPerformanceFileMetadata } from './Live2DPerformanceFileMetadata';
import type {
  Live2DCompositionMember,
  Live2DDeclaredFile,
  Live2DPerformanceDeclaration,
  Live2DPerformanceModelSource,
  Live2DPerformanceReadDiagnostic,
  Live2DPerformanceReadResult,
  Live2DPerformanceSource,
} from './Live2DPerformanceSources';

const paths = new ProjectPathResolver();

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function normalizeReference(reference: string): string {
  const normalized = reference.replace(/\\/g, '/').trim();
  if (/^[a-z]+:\/\//i.test(normalized)) return normalized;
  const mount = normalized.match(/^@mount\/([^/]+)\/(.*)$/);
  if (mount) return `@mount/${mount[1]}/${paths.normalizeRelativePath(mount[2])}`;
  const root = normalized.match(/^(?:[A-Za-z]:\/|\/\/[^/]+\/|\/)/)?.[0];
  return root
    ? `${root}${paths.normalizeRelativePath(normalized.slice(root.length))}`
    : paths.normalizeRelativePath(normalized);
}

function relativeReference(model: string, child: string): string {
  if (paths.isAbsolutePath(child) || paths.isUrlLike(child) || child.startsWith('@mount/')) {
    return normalizeReference(child);
  }
  if (/^[a-z]+:\/\//i.test(model)) return new URL(child, model).href;
  const slash = model.lastIndexOf('/');
  return normalizeReference(`${slash < 0 ? '' : model.slice(0, slash + 1)}${child}`);
}

function pointerKey(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

function declaredFile(model: string, value: unknown): Live2DDeclaredFile | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid declared resource file');
  return { path: value, reference: relativeReference(model, value) };
}

function fadeSeconds(value: unknown, scale: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid declared fade');
  return value / scale;
}

function declaration(
  model: string, pointer: string, value: unknown, modern: boolean,
): Live2DPerformanceDeclaration {
  const raw = record(value) ?? (typeof value === 'string' ? { file: value } : undefined);
  if (!raw) throw new Error(`Invalid performance declaration at ${pointer}`);
  const file = declaredFile(model, modern ? raw.File : raw.file);
  const sound = declaredFile(model, modern ? raw.Sound : raw.sound);
  const fadeInSeconds = fadeSeconds(modern ? raw.FadeInTime : raw.fade_in, modern ? 1 : 1000);
  const fadeOutSeconds = fadeSeconds(modern ? raw.FadeOutTime : raw.fade_out, modern ? 1 : 1000);
  return {
    source: { kind: 'model', model, pointer }, raw,
    ...(file ? { file } : {}),
    ...(sound ? { sound } : {}),
    ...(fadeInSeconds !== undefined ? { fadeInSeconds } : {}),
    ...(fadeOutSeconds !== undefined ? { fadeOutSeconds } : {}),
  };
}

function readDeclarations(json: Record<string, unknown>, modelSource: Live2DPerformanceModelSource): Live2DPerformanceSource[] {
  const model = modelSource.model;
  const modern = json.FileReferences !== undefined;
  const references = modern ? record(json.FileReferences) : json;
  if (!references) throw new Error('Invalid model FileReferences');
  const motions = modern ? references.Motions : references.motions;
  const expressions = modern ? references.Expressions : references.expressions;
  const prefix = modern ? '/FileReferences' : '';
  const entries: Live2DPerformanceSource[] = [];
  if (motions !== undefined) {
    const groups = record(motions);
    if (!groups) throw new Error('Model motions must be an object of groups');
    for (const [key, definitions] of Object.entries(groups)) {
      if (!Array.isArray(definitions)) throw new Error(`Motion group ${key} must be an array`);
      entries.push({
        identity: { model, kind: 'motion', key }, modelSource,
        declarations: definitions.map((value: unknown, index: number) =>
          declaration(model, `${prefix}/${modern ? 'Motions' : 'motions'}/${pointerKey(key)}/${index}`, value, modern)),
      });
    }
  }
  if (expressions !== undefined) {
    const expressionPrefix = `${prefix}/${modern ? 'Expressions' : 'expressions'}`;
    const namedExpressions = Array.isArray(expressions) ? undefined : record(expressions);
    if (!Array.isArray(expressions) && !namedExpressions) throw new Error('Invalid model expressions');
    const definitions = Array.isArray(expressions)
      ? expressions.map((value: unknown, index: number) => {
        const raw = record(value);
        const key = modern ? raw?.Name ?? raw?.name : raw?.name ?? raw?.Name;
        if (typeof key !== 'string') throw new Error(`Missing expression name at ${expressionPrefix}/${index}`);
        return { key, value, pointer: `${expressionPrefix}/${index}` };
      })
      : Object.entries(namedExpressions ?? {})
        .map(([key, value]) => ({ key, value, pointer: `${expressionPrefix}/${pointerKey(key)}` }));
    for (const { key, value, pointer } of definitions) {
      entries.push({
        identity: { model, kind: 'expression', key }, modelSource,
        declarations: [declaration(model, pointer, value, modern)],
      });
    }
  }
  return entries;
}

/**
 * Non-playing model declarations. Dependencies are the existing file-access and
 * stable-reference resolution seams; no runtime, registry or WMDL cache is used.
 * Each read starts fresh so changes and repaired files are immediately visible.
 */
export class Live2DPerformanceSourceReader {
  constructor(
    private readonly fileAccess: Pick<IFileAccess, 'readFile'>,
    private readonly resolveForRead: (reference: string) => Promise<string>,
  ) {}

  async read(
    reference: string | null | undefined,
    options: { readonly includeFileMetadata?: boolean } = {},
  ): Promise<Live2DPerformanceReadResult> {
    if (!reference?.trim()) return { status: 'unconfigured', model: null, models: [], entries: [], diagnostics: [] };
    const models: Live2DPerformanceModelSource[] = [];
    const entries: Live2DPerformanceSource[] = [];
    const diagnostics: Live2DPerformanceReadDiagnostic[] = [];
    // Sharing I/O never merges declarations or their model identities.
    const files = new Map<string, Promise<{ data: string; path: string }>>();
    const visit = async (
      reference: string, composition: readonly Live2DCompositionMember[], ancestors: ReadonlySet<string>,
    ): Promise<void> => {
      let model = reference;
      let resolvedPath: string | undefined;
      let stage: Live2DPerformanceReadDiagnostic['stage'] = 'resolve';
      try {
        model = normalizeReference(reference);
        resolvedPath = await this.resolveForRead(model);
        if (ancestors.has(resolvedPath)) throw new Error('Cyclic Live2D composition');
        if (ancestors.size >= 32) throw new Error('Live2D composition nesting exceeds 32 levels');
        stage = 'read';
        let pending = files.get(resolvedPath);
        if (!pending) {
          pending = this.fileAccess.readFile(resolvedPath);
          files.set(resolvedPath, pending);
        }
        const file = await pending;
        stage = 'parse';
        const json = record(JSON.parse(file.data) as unknown);
        if (!json) throw new Error('Live2D model JSON must be an object');
        const modelSource: Live2DPerformanceModelSource = {
          model, resolvedPath, composition, declaration: json,
          runtimeFamily: describeLive2DModelEntrypoint(model, json).runtimeFamily,
        };
        stage = 'declaration';
        models.push(modelSource);
        if (model.toLowerCase().endsWith('.wmdl') || json.modelRelativePath !== undefined) {
          if (typeof json.modelRelativePath !== 'string' || !json.modelRelativePath.trim()) {
            throw new Error('Invalid WMDL modelRelativePath');
          }
          if (json.subModels !== undefined && !Array.isArray(json.subModels)) throw new Error('Invalid WMDL subModels');
          const children: { path: string; member: Live2DCompositionMember }[] = [{
            path: json.modelRelativePath, member: { model, slot: 'modelRelativePath', declaredPath: json.modelRelativePath },
          }];
          for (const [index, value] of (json.subModels ?? []).entries()) {
            const path = record(value)?.modelRelativePath;
            if (typeof path !== 'string' || !path.trim()) throw new Error(`Invalid WMDL subModels/${index}`);
            children.push({ path, member: { model, slot: 'subModels', index, declaredPath: path } });
          }
          for (const child of children) {
            await visit(relativeReference(model, child.path), [...composition, child.member], new Set([...ancestors, resolvedPath]));
          }
        } else {
          entries.push(...readDeclarations(json, modelSource));
        }
      } catch (error) {
        diagnostics.push({ stage, model, resolvedPath, composition, message: error instanceof Error ? error.message : String(error) });
      }
    };
    await visit(reference, [], new Set());
    if (options.includeFileMetadata) {
      for (const [index, entry] of entries.entries()) {
        const declarations: Live2DPerformanceDeclaration[] = [];
        for (const declared of entry.declarations) {
          let resolvedPath: string | undefined;
          try {
            if (!declared.file) throw new Error(`No file declared at ${declared.source.pointer}`);
            resolvedPath = await this.resolveForRead(declared.file.reference);
            let pending = files.get(resolvedPath);
            if (!pending) {
              pending = this.fileAccess.readFile(resolvedPath);
              files.set(resolvedPath, pending);
            }
            const file = await pending;
            declarations.push({ ...declared, metadata: readLive2DPerformanceFileMetadata(file.data, entry.identity.kind, {
              kind: 'file', reference: declared.file.reference, resolvedPath,
            }) });
          } catch (error) {
            declarations.push(declared);
            diagnostics.push({
              stage: 'metadata', model: entry.identity.model, resource: entry.identity,
              reference: declared.file?.reference, resolvedPath, composition: entry.modelSource.composition,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        entries[index] = { ...entry, declarations };
      }
    }
    return { status: diagnostics.length ? 'failed' : 'ready', model: models[0]?.model ?? reference, models, entries, diagnostics };
  }
}
