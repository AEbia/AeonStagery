import type { IFileAccess } from '../io/IFileAccess';
import type { LoadedTemplatePackage, TemplatePackageScope } from './TemplatePackageManifest';
import { TEMPLATE_PACKAGE_MANIFEST_FILE, TemplatePackageLoader } from './TemplatePackageLoader';

const LEGACY_TEMPLATE_MANIFEST_FILE = 'manifest.json';

export interface TemplatePackageDiscoveryOptions {
  libraryRoots: string[];
  projectRoot?: string | null;
}

export interface TemplatePackageDiscoveryResult {
  packages: LoadedTemplatePackage[];
  issues: TemplatePackageDiscoveryIssue[];
}

export interface TemplatePackageDiscoveryIssue {
  root: string;
  path: string;
  message: string;
}

export class TemplatePackageDiscovery {
  private loader: TemplatePackageLoader;

  constructor(private fileAccess: Pick<IFileAccess, 'readFile' | 'readDir' | 'exists' | 'join' | 'dirname'> & Partial<IFileAccess>) {
    this.loader = new TemplatePackageLoader(fileAccess);
  }

  async discoverFromLibraryRoots(options: TemplatePackageDiscoveryOptions): Promise<TemplatePackageDiscoveryResult> {
    const packages: LoadedTemplatePackage[] = [];
    const issues: TemplatePackageDiscoveryIssue[] = [];
    const seenRoots = new Set<string>();
    const seenTemplateRoots = new Set<string>();

    for (const root of options.libraryRoots) {
      const normalizedRoot = normalizeRoot(root);
      if (!normalizedRoot || seenRoots.has(normalizedRoot.toLowerCase())) continue;
      seenRoots.add(normalizedRoot.toLowerCase());

      const scope = sameRoot(normalizedRoot, options.projectRoot) ? 'project' : 'user';
      // Collected performance packages can live directly in a configured library
      // or use the package directory itself as the library root.
      const templateRoots = [{ path: normalizedRoot, performanceOnly: !/(?:^|\/)templates?$/i.test(normalizedRoot) }];
      for (const directoryName of ['template', 'templates']) {
        templateRoots.push({ path: await this.fileAccess.join(normalizedRoot, directoryName), performanceOnly: false });
      }
      for (const templateRoot of templateRoots) {
        const key = normalizeRoot(templateRoot.path).toLowerCase();
        if (seenTemplateRoots.has(key)) continue;
        seenTemplateRoots.add(key);
        const result = await this.discoverTemplateRoot(scope, normalizedRoot, templateRoot.path, templateRoot.performanceOnly);
        packages.push(...result.packages);
        issues.push(...result.issues);
      }
    }

    const seenPackages = new Set<string>();
    const uniquePackages = packages.filter(pkg => {
      const key = normalizeRoot(pkg.source.packageRoot).toLowerCase();
      if (seenPackages.has(key)) return false;
      seenPackages.add(key);
      return true;
    });
    const identities = new Map<string, string>();
    for (const templatePackage of uniquePackages) {
      const metadata = templatePackage.manifest.template;
      for (const id of [metadata.id, ...(metadata.aliases ?? [])]) {
        const previous = identities.get(id);
        if (previous && previous !== metadata.id) {
          issues.push({
            root: templatePackage.source.packageRoot,
            path: templatePackage.source.manifestPath ?? templatePackage.source.packageRoot,
            message: `Template identity "${id}" is claimed by both "${previous}" and "${metadata.id}" (alias collision).`,
          });
        } else identities.set(id, metadata.id);
      }
    }

    return { packages: uniquePackages, issues };
  }

  private async discoverTemplateRoot(
    scope: TemplatePackageScope,
    root: string,
    templateRoot: string,
    performanceOnly = false,
  ): Promise<TemplatePackageDiscoveryResult> {
    const packages: LoadedTemplatePackage[] = [];
    const issues: TemplatePackageDiscoveryIssue[] = [];

    try {
      const manifestPath = await this.fileAccess.join(templateRoot, TEMPLATE_PACKAGE_MANIFEST_FILE);
      if (await this.fileAccess.exists(manifestPath)) {
        const pkg = await this.loader.loadFromPackageRoot(scope, templateRoot);
        if (!performanceOnly || pkg.manifest.performanceResources) packages.push(pkg);
      } else if (!performanceOnly && await this.fileAccess.exists(await this.fileAccess.join(templateRoot, LEGACY_TEMPLATE_MANIFEST_FILE))) {
        issues.push(createIssue(
          root,
          templateRoot,
          new Error(`Template package root requires ${TEMPLATE_PACKAGE_MANIFEST_FILE}; manifest.json is legacy-only`),
        ));
      }
    } catch (error) {
      issues.push(createIssue(root, templateRoot, error));
    }

    let entries: Awaited<ReturnType<IFileAccess['readDir']>>;
    try {
      entries = await this.fileAccess.readDir(templateRoot);
    } catch {
      return { packages, issues };
    }

    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      try {
        const manifestPath = await this.fileAccess.join(entry.path, TEMPLATE_PACKAGE_MANIFEST_FILE);
        if (!(await this.fileAccess.exists(manifestPath))) {
          if (!performanceOnly && await this.fileAccess.exists(await this.fileAccess.join(entry.path, LEGACY_TEMPLATE_MANIFEST_FILE))) {
            issues.push(createIssue(
              root,
              entry.path,
              new Error(`Template package requires ${TEMPLATE_PACKAGE_MANIFEST_FILE}; manifest.json is legacy-only`),
            ));
          }
          continue;
        }
        const pkg = await this.loader.loadFromManifestPath(scope, manifestPath);
        if (!performanceOnly || pkg.manifest.performanceResources) packages.push(pkg);
      } catch (error) {
        issues.push(createIssue(root, entry.path, error));
      }
    }

    return { packages, issues };
  }
}

function createIssue(root: string, path: string, error: unknown): TemplatePackageDiscoveryIssue {
  return {
    root,
    path,
    message: error instanceof Error ? error.message : String(error),
  };
}

function normalizeRoot(root: string): string {
  return root.replace(/\\/g, '/').trim().replace(/\/+$/, '');
}

function sameRoot(left: string, right?: string | null): boolean {
  const normalizedRight = normalizeRoot(right ?? '');
  return !!normalizedRight && normalizeRoot(left).toLowerCase() === normalizedRight.toLowerCase();
}
