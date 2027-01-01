const STANDARD_ASSET_ROOTS = new Set([
  'animation',
  'background',
  'bgm',
  'figure',
  'project',
  'template',
  'vocal',
  'images',
]);

/**
 * Resolves runtime asset paths (project-relative, @mount, file://, asset://, http)
 * and constructs runtime audio elements for ScriptEngine coordinators.
 */
export class RuntimeAssetResolver {
  private basePath = '';

  setBasePath(path: string): void {
    this.basePath = path;
  }

  getBasePath(): string {
    return this.basePath;
  }

  normalizePath(pathValue: string): string {
    const normalized = (pathValue || '').replace(/\\/g, '/').trim();
    const withoutLeadingSlash = normalized.replace(/^\/+/, '');
    const topLevel = withoutLeadingSlash.split('/')[0];
    if (
      normalized.startsWith('/')
      && !normalized.startsWith('//')
      && !/^\/[a-zA-Z]:\//.test(normalized)
      && STANDARD_ASSET_ROOTS.has(topLevel)
    ) {
      return withoutLeadingSlash;
    }
    return normalized;
  }

  resolvePath(relativePath: string): string {
    if (
      !relativePath
      || relativePath.startsWith('asset://')
      || relativePath.startsWith('file://')
      || relativePath.startsWith('http')
    ) {
      return relativePath;
    }
    if (relativePath.replace(/\\/g, '/').trim().startsWith('@mount/')) {
      throw new Error(`Mounted asset references require asynchronous project resolution: "${relativePath}"`);
    }
    const base = this.basePath.replace(/\\/g, '/');
    let absolutePath = this.normalizePath(relativePath);
    if (absolutePath.startsWith('./')) {
      absolutePath = absolutePath.substring(2);
    }
    if (!absolutePath.match(/^[a-zA-Z]:\//) && !absolutePath.startsWith('/')) {
      absolutePath = `${base}/${absolutePath}`;
    }

    // Thoroughly scrub relative dot segments from the final URL path
    let cleanUrlPath = absolutePath.replace(/\/+/g, '/');
    if (cleanUrlPath.startsWith('./')) {
      cleanUrlPath = cleanUrlPath.substring(2);
    }
    cleanUrlPath = cleanUrlPath.replace(/\/\.\//g, '/');

    return encodeURI(`asset://localhost/${cleanUrlPath}`);
  }

  async resolvePathAsync(relativePath: string): Promise<string> {
    const normalized = this.normalizePath(relativePath);
    if (!normalized || normalized.startsWith('asset://') || normalized.startsWith('http')) {
      return normalized;
    }
    const projectResources = window.AeonStagery?.services?.projectResources;
    const isFileSystemAbsolute = /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('//');

    if (projectResources?.getCurrentProject?.() && !normalized.startsWith('file://') && !isFileSystemAbsolute) {
      return projectResources.resolveForRuntime(normalized);
    }

    return this.resolvePath(normalized);
  }

  createRuntimeAudio(src: string): HTMLAudioElement {
    const audio = document.createElement('audio');
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';
    audio.src = src;
    return audio;
  }
}
