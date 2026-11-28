export const REPOSITORY = {
  type: 'git',
  url: 'git+https://github.com/Guepard-Corp/qwery-core.git',
};

export const PUBLISH_CONFIG = { access: 'public', provenance: true };

export interface ExportTarget {
  bun?: string;
  types: string;
  import: string;
}

export interface WorkspaceManifest {
  name: string;
  version: string;
  private?: boolean;
  exports?: Record<string, ExportTarget>;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  [field: string]: unknown;
}

export interface CliTarget {
  releaseName: string;
  os: 'darwin' | 'linux';
  cpu: 'arm64' | 'x64';
}

export const CLI_TARGETS: readonly CliTarget[] = [
  { releaseName: 'qwery-macos-aarch64', os: 'darwin', cpu: 'arm64' },
  { releaseName: 'qwery-macos-x86_64', os: 'darwin', cpu: 'x64' },
  { releaseName: 'qwery-linux-x86_64', os: 'linux', cpu: 'x64' },
  { releaseName: 'qwery-linux-aarch64', os: 'linux', cpu: 'arm64' },
];

export function cliPlatformPackageName(target: Pick<CliTarget, 'os' | 'cpu'>): string {
  return `@qwery/cli-${target.os}-${target.cpu}`;
}

export function stagedDirectoryName(packageName: string): string {
  return packageName.replace(/^@/, '').replace('/', '-');
}

export function normalizeVersion(version: string): string {
  const normalized = version.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new Error(`not a semantic version: ${version}`);
  }
  return normalized;
}

function pinWorkspaceDependencies(
  dependencies: Record<string, string>,
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(dependencies).map(([name, range]) => [
      name,
      range.startsWith('workspace:') ? version : range,
    ]),
  );
}

function stripSourceCondition(exports: Record<string, ExportTarget>): Record<string, ExportTarget> {
  return Object.fromEntries(
    Object.entries(exports).map(([subpath, target]) => [
      subpath,
      { types: target.types, import: target.import },
    ]),
  );
}

export function toPublishedManifest(manifest: WorkspaceManifest, version: string): WorkspaceManifest {
  const { scripts: _scripts, devDependencies: _devDependencies, ...published } = manifest;
  return {
    ...published,
    version,
    ...(manifest.exports ? { exports: stripSourceCondition(manifest.exports) } : {}),
    ...(manifest.dependencies
      ? { dependencies: pinWorkspaceDependencies(manifest.dependencies, version) }
      : {}),
  };
}

export function publishOrder(manifests: readonly WorkspaceManifest[]): WorkspaceManifest[] {
  const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  const ordered: WorkspaceManifest[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (manifest: WorkspaceManifest): void => {
    if (visited.has(manifest.name)) return;
    if (visiting.has(manifest.name)) throw new Error(`dependency cycle through ${manifest.name}`);
    visiting.add(manifest.name);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      const internal = byName.get(dependency);
      if (internal) visit(internal);
    }
    visiting.delete(manifest.name);
    visited.add(manifest.name);
    ordered.push(manifest);
  };

  for (const manifest of [...manifests].sort((a, b) => a.name.localeCompare(b.name))) visit(manifest);
  return ordered;
}

export function cliPlatformManifest(target: CliTarget, version: string): Record<string, unknown> {
  return {
    name: cliPlatformPackageName(target),
    version,
    description: `The qwery CLI binary for ${target.os}-${target.cpu}.`,
    license: 'MIT',
    repository: REPOSITORY,
    os: [target.os],
    cpu: [target.cpu],
    files: ['lib'],
    publishConfig: PUBLISH_CONFIG,
  };
}

export function cliLauncherManifest(version: string): Record<string, unknown> {
  return {
    name: 'qwery',
    version,
    description: 'AI data agent with a TUI, talk your data with confidence.',
    homepage: 'https://qwery.run',
    license: 'MIT',
    repository: REPOSITORY,
    type: 'module',
    bin: { qwery: 'bin/qwery.js' },
    files: ['bin'],
    engines: { node: '>=18' },
    optionalDependencies: Object.fromEntries(
      CLI_TARGETS.map((target) => [cliPlatformPackageName(target), version]),
    ),
    publishConfig: PUBLISH_CONFIG,
  };
}
