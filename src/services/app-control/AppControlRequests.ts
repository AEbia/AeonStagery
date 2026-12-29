import { EXPORT_CONTAINER_CODECS, getExportVideoCodec, getSoftwareEncoder, resolveExportEncoding } from '../../api/exportEncoding';
import type { AppControlSnapshotRequest } from '../../api/types/app-control';
import type { ExportConfig } from '../../api/types/export';
import { validateVideoFormat, type ProjectVideoFormat } from '../../api/types/video-format';
import { getRecommendedBitrate } from '../../api/videoBitrate';

export class ControlError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function invalid(message: string): never {
  throw new ControlError('invalid_argument', message);
}

type Payload = Record<string, unknown>;

export function readPayload(value: unknown = {}): Payload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Expected an object payload.');
  return value as Payload;
}

export function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid(`${name} must be a non-empty string.`);
  return value.trim();
}

function numberOption(payload: Payload, name: string): number | undefined {
  const value = payload[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${name} must be a finite number.`);
  return value;
}

function flag(payload: Payload, name: string, fallback: boolean): boolean {
  const value = payload[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') invalid(`${name} must be a boolean.`);
  return value;
}

export function sceneRelativePath(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const path = requiredString(value, 'sceneRelPath').replace(/\\/g, '/');
  if (/^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(path)) invalid('sceneRelPath must be project-relative.');
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.pop()) invalid('sceneRelPath escapes the project directory.');
    } else {
      parts.push(part);
    }
  }
  if (!parts.length) invalid('sceneRelPath must specify a file.');
  return parts.join('/');
}

export type SnapshotOptions = AppControlSnapshotRequest & ProjectVideoFormat & (
  | { outputPath: string; outputDir?: never }
  | { outputDir: string; outputPath?: never }
);

export function snapshotOptions(payload: Payload, format: ProjectVideoFormat): SnapshotOptions {
  const { times, outputDir, outputPath } = payload;
  if (!Array.isArray(times) || !times.length
    || !times.every((t: unknown) => typeof t === 'number' && Number.isFinite(t) && t >= 0)) {
    invalid('times must be a non-empty array of finite, non-negative seconds.');
  }
  if ((outputDir === undefined) === (outputPath === undefined)) invalid('Specify exactly one of outputDir or outputPath.');
  if (outputPath !== undefined && times.length !== 1) invalid('Multiple frames require outputDir.');
  const width = numberOption(payload, 'width');
  const height = numberOption(payload, 'height');
  const scale = numberOption(payload, 'scale') ?? 1;
  if ((width ?? 1) <= 0 || (height ?? 1) <= 0 || scale <= 0) invalid('width, height and scale must be positive.');
  const ratio = format.width / format.height;
  const pixels = (size: number) => {
    const result = Math.max(1, Math.round(size * scale));
    if (!Number.isSafeInteger(result)) invalid('Invalid snapshot dimensions.');
    return result;
  };
  return {
    times, fps: format.fps, includeSubtitles: flag(payload, 'includeSubtitles', true),
    width: pixels(width ?? (height === undefined ? format.width : height * ratio)),
    height: pixels(height ?? (width === undefined ? format.height : width / ratio)),
    ...(outputPath === undefined
      ? { outputDir: requiredString(outputDir, 'outputDir') }
      : { outputPath: requiredString(outputPath, 'outputPath') }),
  };
}

export function renderConfig(payload: Payload, project: ProjectVideoFormat, duration: number): ExportConfig {
  const outputPath = requiredString(payload.outputPath, 'outputPath');
  const format = payload.format === undefined ? (/\.mov$/i.test(outputPath) ? 'mov' : 'mp4') : payload.format;
  if (format !== 'mp4' && format !== 'mov') invalid('format must be mp4 or mov.');
  const width = numberOption(payload, 'width') ?? project.width;
  const height = numberOption(payload, 'height') ?? project.height;
  const fps = numberOption(payload, 'fps') ?? project.fps;
  const formatError = validateVideoFormat({ width, height, fps });
  if (formatError) invalid(formatError);
  const rangeStart = numberOption(payload, 'rangeStart') ?? 0;
  const rangeEnd = numberOption(payload, 'rangeEnd') ?? duration;
  if (rangeStart < 0 || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) invalid('Invalid render range.');
  const subtitleOnly = flag(payload, 'subtitleOnly', false);
  const subtitleChroma = flag(payload, 'subtitleChroma', false);
  const crf = numberOption(payload, 'crf');
  const bitrate = numberOption(payload, 'bitrateMbps');
  if (crf !== undefined && bitrate !== undefined) invalid('Specify only one of crf and bitrateMbps.');
  const { speed } = payload;
  if (speed !== undefined && speed !== 'fast' && speed !== 'balanced' && speed !== 'quality') invalid('Invalid encoding speed.');
  const encoder = payload.encoder === undefined ? undefined : requiredString(payload.encoder, 'encoder');
  const requested = payload.codec === undefined ? undefined : requiredString(payload.codec, 'codec');
  try {
    const codecs = EXPORT_CONTAINER_CODECS[format];
    const namedCodec = codecs.find(codec => codec === requested);
    const explicitEncoder = encoder ?? (namedCodec ? undefined : requested);
    const videoCodec = namedCodec ?? (requested ? getExportVideoCodec(requested)
      : encoder && encoder !== 'auto' ? getExportVideoCodec(encoder) : codecs[0]);
    if (!codecs.includes(videoCodec)) invalid('Incompatible codec and container.');
    if (subtitleOnly && videoCodec !== 'prores') invalid('Transparent subtitles require MOV with ProRes.');
    if (subtitleChroma && (format !== 'mp4' || videoCodec !== 'h264')) invalid('Chroma subtitles require MP4 with H.264.');
    const codec = getSoftwareEncoder(videoCodec);
    const bitrateMbps = bitrate ?? getRecommendedBitrate(width, height, fps, codec).standard;
    const ffmpeg = videoCodec === 'prores' || subtitleChroma || crf !== undefined
      || speed !== undefined || (explicitEncoder !== undefined && explicitEncoder !== 'auto');
    const config: ExportConfig = {
      outputPath, format, codec, width, height, fps, rangeStart, rangeEnd, bitrateMbps,
      includeAudio: flag(payload, 'includeAudio', true), includeSubtitles: flag(payload, 'includeSubtitles', true),
      subtitleOnly, subtitleChroma, backend: ffmpeg ? 'rawpixels' : 'webcodecs',
      encoding: {
        videoCodec, implementation: ffmpeg ? 'ffmpeg' : 'auto', quality: 'balanced',
        ffmpegEncoder: explicitEncoder, speed,
        rateControl: crf !== undefined ? { mode: 'crf', crf }
          : videoCodec === 'prores' && bitrate === undefined ? undefined : { mode: 'bitrate', bitrateMbps },
      },
    };
    resolveExportEncoding(config);
    return config;
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error));
  }
}
