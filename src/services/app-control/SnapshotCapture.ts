import type { ExportAdapter } from '../../api/adapters/ExportAdapter';
import type { AppControlSnapshotFrame, AppControlSnapshotResult } from '../../api/types/app-control';
import type { AeonStageryElectronAPI } from '../../api/types/window';
import type { SnapshotOptions } from './AppControlRequests';

export interface CaptureFileAccess {
  fs: Pick<AeonStageryElectronAPI['fs'], 'ensureDir' | 'writeFile'>;
  path: Pick<AeonStageryElectronAPI['path'], 'join' | 'dirname'>;
}

export async function ensureDirectory({ fs }: CaptureFileAccess, directory: string): Promise<void> {
  const result = await fs.ensureDir(directory);
  if (!result.success) throw new Error(result.error || `Cannot create ${directory}.`);
}

async function encodePng(canvas: HTMLCanvasElement): Promise<ArrayBuffer> {
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Failed to encode the captured frame as PNG.');
  return blob.arrayBuffer();
}

/** The canvas supplied by FrameCaptureEngine already includes the custom HTML composite. */
export async function captureSnapshots(
  options: SnapshotOptions,
  adapter: Pick<ExportAdapter, 'captureFrames'>,
  io: CaptureFileAccess,
  signal: AbortSignal,
): Promise<AppControlSnapshotResult> {
  const { times, width, height, fps, outputDir, outputPath } = options;
  const frames: AppControlSnapshotFrame[] = [];
  const directory = outputDir ?? await io.path.dirname(outputPath);
  signal.throwIfAborted();
  await ensureDirectory(io, directory);
  signal.throwIfAborted();
  await adapter.captureFrames({
    times, width, height, fps, includeSubtitles: options.includeSubtitles !== false,
    outputPath: outputPath ?? directory,
    backend: {
      async init() {},
      async encodeFrame({ canvas, frameIndex }) {
        signal.throwIfAborted();
        if (!canvas) throw new Error('Missing snapshot canvas.');
        const time = times[frameIndex];
        const name = `frame-${String(frameIndex + 1).padStart(4, '0')}-t${time.toFixed(3)}s.png`;
        const bytes = await encodePng(canvas);
        const path = outputPath ?? await io.path.join(directory, name);
        signal.throwIfAborted();
        const result = await io.fs.writeFile(path, bytes);
        if (!result.success) throw new Error(result.error || `Cannot write ${path}.`);
        frames.push({ time, path, width, height });
      },
      async finish() {},
    },
  }, signal);
  return { frames };
}
