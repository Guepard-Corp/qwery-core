#!/usr/bin/env bun
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  normalizeVersion,
  publishOrder,
  stagedDirectoryName,
  toPublishedManifest,
  type WorkspaceManifest,
} from './npm-packaging';

const ROOT = join(import.meta.dir, '..');

const { values } = parseArgs({
  options: {
    version: { type: 'string' },
    out: { type: 'string', default: join(ROOT, 'dist-npm') },
  },
});

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf-8')) as T;
}

const rootManifest = readJson<WorkspaceManifest & { workspaces: string[] }>(join(ROOT, 'package.json'));
const version = normalizeVersion(values.version ?? rootManifest.version);
const outDir = values.out;

const libraries = rootManifest.workspaces
  .filter((workspace) => workspace.startsWith('packages/'))
  .map((workspace) => ({
    dir: join(ROOT, workspace),
    manifest: readJson<WorkspaceManifest>(join(ROOT, workspace, 'package.json')),
  }))
  .filter(({ manifest }) => manifest.private !== true);

const dirByName = new Map(libraries.map(({ dir, manifest }) => [manifest.name, dir]));
const ordered = publishOrder(libraries.map(({ manifest }) => manifest));

function readme(manifest: WorkspaceManifest): string {
  return `# ${manifest.name}\n\nPart of [qwery](https://qwery.run), the AI data agent. Source and documentation: https://github.com/Guepard-Corp/qwery-core.\n`;
}

mkdirSync(outDir, { recursive: true });
const staged: string[] = [];
for (const manifest of ordered) {
  const sourceDir = dirByName.get(manifest.name) as string;
  if (!existsSync(join(sourceDir, 'dist'))) {
    throw new Error(`${manifest.name} has no dist; run "bun run build" first`);
  }
  const target = join(outDir, stagedDirectoryName(manifest.name));
  rmSync(target, { recursive: true, force: true });
  cpSync(join(sourceDir, 'dist'), join(target, 'dist'), {
    recursive: true,
    filter: (path) => !path.endsWith('.map'),
  });
  cpSync(join(ROOT, 'LICENCE'), join(target, 'LICENSE'));
  const packageReadme = join(sourceDir, 'README.md');
  if (existsSync(packageReadme)) cpSync(packageReadme, join(target, 'README.md'));
  else writeFileSync(join(target, 'README.md'), readme(manifest));
  writeFileSync(
    join(target, 'package.json'),
    `${JSON.stringify(toPublishedManifest(manifest, version), null, 2)}\n`,
  );
  staged.push(stagedDirectoryName(manifest.name));
}

writeFileSync(join(outDir, 'libraries.txt'), `${staged.join('\n')}\n`);
console.log(`staged ${staged.length} libraries at ${version} in ${outDir}`);
