import type {
  CurrentSceneDocument,
  PreparedCompiledScene,
  SemanticSceneBundle,
} from '../../api/types/semantic-scene';
import {
  RuntimeAssetPreparer,
  type RuntimeAssetResolver,
} from './RuntimeAssetPreparer';
import { SceneDocumentCodec, sceneDocumentCodec } from './SceneDocumentCodec';
import { SceneStatementCompiler, sceneStatementCompiler } from './SceneStatementCompiler';
import {
  getSceneDocumentCanonicalOrder,
  withSceneDocumentCanonicalOrder,
} from './SceneDocumentCanonicalOrder';

export type SemanticSourceReadiness = (
  document: CurrentSceneDocument,
) => CurrentSceneDocument | Promise<CurrentSceneDocument>;

export interface SemanticScenePreparation {
  readonly prepareSource?: SemanticSourceReadiness;
  readonly preparePerformances?: (source: CurrentSceneDocument, prepared: PreparedCompiledScene) => Promise<PreparedCompiledScene>;
}

export interface SemanticScenePipelineOptions extends SemanticScenePreparation {
  readonly resolveAsset: RuntimeAssetResolver;
  /** Isolate per-call resource snapshots across concurrent scene preparations. */
  readonly createPreparation?: () => Promise<SemanticScenePreparation>;
  readonly codec?: SceneDocumentCodec;
  readonly compiler?: SceneStatementCompiler;
}

export class SemanticScenePipeline {
  private readonly codec: SceneDocumentCodec;
  private readonly compiler: SceneStatementCompiler;
  private readonly runtimeAssetPreparer: RuntimeAssetPreparer;
  private readonly createPreparation?: SemanticScenePipelineOptions['createPreparation'];
  private readonly prepareSource?: SemanticSourceReadiness;
  private readonly preparePerformances?: SemanticScenePipelineOptions['preparePerformances'];

  constructor(options: SemanticScenePipelineOptions) {
    this.codec = options.codec ?? sceneDocumentCodec;
    this.compiler = options.compiler ?? sceneStatementCompiler;
    this.runtimeAssetPreparer = new RuntimeAssetPreparer({
      resolveAsset: options.resolveAsset,
    });
    this.createPreparation = options.createPreparation;
    this.prepareSource = options.prepareSource;
    this.preparePerformances = options.preparePerformances;
  }

  async processRawJson(rawJson: string): Promise<SemanticSceneBundle> {
    return this.processDocument(JSON.parse(rawJson));
  }

  async processDocument(input: unknown): Promise<SemanticSceneBundle> {
    const canonicalOrder = getSceneDocumentCanonicalOrder(
      isSceneDocumentLike(input) ? input : undefined,
    );
    const parsed = this.codec.parseAndValidate(input);
    const preparation = await this.createPreparation?.();
    const prepareSource = preparation?.prepareSource ?? this.prepareSource;
    const preparePerformances = preparation?.preparePerformances ?? this.preparePerformances;
    const readySource = prepareSource ? await prepareSource(parsed) : parsed;
    // The codec already detached, validated and froze parsed. Revalidate only
    // when source readiness actually produced a different document.
    const validatedSource = readySource === parsed ? parsed : this.codec.parseAndValidate(readySource);
    const source = canonicalOrder
      ? withSceneDocumentCanonicalOrder(validatedSource, canonicalOrder)
      : validatedSource;
    const compiled = this.compiler.compile(source);
    const assets = await this.runtimeAssetPreparer.prepare(compiled);
    const prepared = preparePerformances ? await preparePerformances(source, assets) : assets;
    return Object.freeze({ source, compiled, prepared });
  }
}

function isSceneDocumentLike(input: unknown): input is CurrentSceneDocument {
  return typeof input === 'object' && input !== null;
}
