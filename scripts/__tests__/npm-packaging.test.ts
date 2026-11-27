import { describe, expect, test } from 'bun:test';
import {
  CLI_TARGETS,
  cliLauncherManifest,
  cliPlatformManifest,
  normalizeVersion,
  publishOrder,
  stagedDirectoryName,
  toPublishedManifest,
  type WorkspaceManifest,
} from '../npm-packaging';

const domain: WorkspaceManifest = {
  name: '@qwery/domain',
  version: '0.0.1',
  exports: {
    '.': { bun: './src/index.ts', types: './dist/index.d.ts', import: './dist/index.js' },
  },
  scripts: { build: 'bun ../../tooling/build-package.ts' },
  dependencies: { zod: '^4.4.3' },
};

const sdk: WorkspaceManifest = {
  name: '@qwery/agent-factory-sdk',
  version: '0.0.1',
  dependencies: { '@qwery/domain': 'workspace:*', ai: '^6.0.0' },
  devDependencies: { '@types/pg': '^8.20.0' },
};

const application: WorkspaceManifest = {
  name: '@qwery/application',
  version: '0.0.1',
  dependencies: { '@qwery/agent-factory-sdk': 'workspace:*', '@qwery/domain': 'workspace:^' },
};

describe('toPublishedManifest', () => {
  test('points exports at dist only and drops the workspace-only fields', () => {
    const published = toPublishedManifest(domain, '1.2.3');
    expect(published.version).toBe('1.2.3');
    expect(published.exports).toEqual({ '.': { types: './dist/index.d.ts', import: './dist/index.js' } });
    expect(published.scripts).toBeUndefined();
  });

  test('pins workspace dependencies to the released version and keeps the others', () => {
    const published = toPublishedManifest(sdk, '1.2.3');
    expect(published.dependencies).toEqual({ '@qwery/domain': '1.2.3', ai: '^6.0.0' });
    expect(published.devDependencies).toBeUndefined();
  });
});

describe('publishOrder', () => {
  test('publishes every package after its internal dependencies', () => {
    const names = publishOrder([application, sdk, domain]).map((manifest) => manifest.name);
    expect(names).toEqual(['@qwery/domain', '@qwery/agent-factory-sdk', '@qwery/application']);
  });

  test('rejects a dependency cycle', () => {
    const a: WorkspaceManifest = { name: 'a', version: '0', dependencies: { b: 'workspace:*' } };
    const b: WorkspaceManifest = { name: 'b', version: '0', dependencies: { a: 'workspace:*' } };
    expect(() => publishOrder([a, b])).toThrow('dependency cycle');
  });
});

describe('normalizeVersion', () => {
  test('accepts a tag name and a prerelease', () => {
    expect(normalizeVersion('v0.3.0')).toBe('0.3.0');
    expect(normalizeVersion('1.0.0-beta.2')).toBe('1.0.0-beta.2');
  });

  test('rejects a ref that is not a version', () => {
    expect(() => normalizeVersion('main')).toThrow('not a semantic version');
  });
});

describe('cli manifests', () => {
  test('each platform package is restricted to its os and cpu', () => {
    const manifest = cliPlatformManifest(
      { releaseName: 'qwery-macos-x86_64', os: 'darwin', cpu: 'x64' },
      '1.0.0',
    );
    expect(manifest).toMatchObject({ name: '@qwery/cli-darwin-x64', os: ['darwin'], cpu: ['x64'] });
  });

  test('the launcher depends optionally on every platform package at its own version', () => {
    const manifest = cliLauncherManifest('1.0.0');
    expect(manifest.bin).toEqual({ qwery: 'bin/qwery.js' });
    expect(Object.keys(manifest.optionalDependencies as object)).toHaveLength(CLI_TARGETS.length);
    expect(Object.values(manifest.optionalDependencies as object)).toEqual(CLI_TARGETS.map(() => '1.0.0'));
  });

  test('scoped names become flat staging directories', () => {
    expect(stagedDirectoryName('@qwery/cli-linux-arm64')).toBe('qwery-cli-linux-arm64');
    expect(stagedDirectoryName('qwery')).toBe('qwery');
  });
});
