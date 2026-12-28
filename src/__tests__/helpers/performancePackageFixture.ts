import type { IFileAccess } from '../../services/io/IFileAccess';
import { Live2DPerformanceSourceReader } from '../../services/live2d/Live2DPerformanceSourceReader';
import {
  modelPerformanceSourceId,
  writeAuthoredPerformancePackage,
  type PerformancePackageDraftEntry,
} from '../../services/live2d/PerformancePackageAuthoring';
import { preparePackageFile } from '../../services/live2d/PerformancePackageFiles';
import type { PerformancePackageDiagnostic } from '../../services/live2d/PerformancePackageService';
import type { TemplatePackageManifest } from '../../services/template-package/TemplatePackageManifest';

/**
 * Test fixture builder for creating a package directory on disk directly from a source model
 * using the production authoring writer (`writeAuthoredPerformancePackage`).
 */
export async function createFixturePackageFromModel(
  files: IFileAccess,
  resolveForRead: (reference: string) => Promise<string>,
  input: {
    readonly model: string;
    readonly destination: string;
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly descriptions?: Readonly<Record<string, string>>;
  },
): Promise<{
  readonly manifest: TemplatePackageManifest;
  readonly diagnostics: readonly PerformancePackageDiagnostic[];
  readonly uniqueFiles: number;
}> {
  const reader = new Live2DPerformanceSourceReader(files, resolveForRead);
  const source = await reader.read(input.model);
  if (source.status !== 'ready') {
    throw new Error(source.diagnostics.map(item => item.message).join('; ') || 'Model is unavailable');
  }
  const diagnostics: PerformancePackageDiagnostic[] = [];
  const roleNames = new Set<string>();
  const entries: PerformancePackageDraftEntry[] = [];
  for (const entry of source.entries) {
    const declarations = entry.declarations.filter(declaration => declaration.file?.reference);
    if (!declarations.length) {
      diagnostics.push({ code: 'missing-file', key: entry.identity.key, message: 'Declaration has no resource file' });
      continue;
    }
    let validCount = 0;
    for (const declaration of declarations) {
      const reference = declaration.file!.reference;
      let rawBytes: Uint8Array;
      try {
        const filePath = await resolveForRead(reference);
        rawBytes = files.readBinaryFile
          ? new Uint8Array((await files.readBinaryFile(filePath)).data)
          : new TextEncoder().encode((await files.readFile(filePath)).data);
      } catch (error) {
        diagnostics.push({ code: 'missing-file', key: entry.identity.key, message: String(error) });
        continue;
      }
      try {
        preparePackageFile(rawBytes, entry.identity.kind, reference);
        validCount += 1;
      } catch (error) {
        diagnostics.push({ code: 'invalid-file', key: entry.identity.key, message: String(error) });
      }
    }
    if (!validCount) continue;
    const sourceKey = entry.identity.key;
    const slash = sourceKey.lastIndexOf('/');
    const owner = slash >= 0 ? sourceKey.slice(0, slash) : undefined;
    if (owner) roleNames.add(owner);
    entries.push({
      id: `${entry.identity.kind}:${sourceKey}:${entry.modelSource.composition.map(member => `${member.slot}:${member.index ?? 0}`).join('/')}`,
      kind: entry.identity.kind,
      sourceKey,
      ...(owner ? { owner } : {}),
      ...(input.descriptions?.[sourceKey] !== undefined ? { description: input.descriptions[sourceKey] } : {}),
      source: { kind: 'model', model: input.model, resourceId: modelPerformanceSourceId(entry) },
    });
  }
  const roles = [...roleNames].map(name => ({ name }));
  const manifest = await writeAuthoredPerformancePackage(
    { id: input.id, name: input.name, roles, entries },
    {
      files,
      destination: input.destination,
      resolveForRead,
      resolveExisting: async relative => files.join(input.destination, relative),
      version: input.version,
    },
  );
  const manifestPath = await files.join(input.destination, 'manifest.v2.json');
  await files.ensureDir(input.destination);
  await files.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifest, diagnostics, uniqueFiles: manifest.assets?.index?.length ?? 0 };
}
