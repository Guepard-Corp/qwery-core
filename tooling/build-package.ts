#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

interface ExportTarget {
  bun: string;
  types: string;
  import: string;
}

interface PackageManifest {
  name: string;
  exports: Record<string, ExportTarget>;
}

const RELATIVE_SPECIFIER = /(from\s+|import\s*\(\s*|import\s+)(['"])(\.{1,2}\/[^'"]*)\2/g;

function readManifest(packageDir: string): PackageManifest {
  return JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8')) as PackageManifest;
}

function sourceEntrypoints(packageDir: string, manifest: PackageManifest): string[] {
  return Object.values(manifest.exports).map((target) => resolve(packageDir, target.bun));
}

function emitDeclarations(packageDir: string): void {
  const tsc = join(import.meta.dir, '..', 'node_modules', '.bin', 'tsc');
  execFileSync(tsc, ['-b', join(packageDir, 'tsconfig.json')], { stdio: 'inherit' });
}

async function bundleJavaScript(packageDir: string, entrypoints: string[]): Promise<void> {
  const result = await Bun.build({
    entrypoints,
    root: join(packageDir, 'src'),
    outdir: join(packageDir, 'dist'),
    target: 'node',
    format: 'esm',
    splitting: true,
    packages: 'external',
    naming: { chunk: 'chunks/[name]-[hash].[ext]' },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error(`bundling failed for ${packageDir}`);
  }
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

export function resolveDeclarationSpecifier(fromFile: string, specifier: string): string {
  const target = resolve(dirname(fromFile), specifier);
  if (existsSync(`${target}.d.ts`)) return `${specifier}.js`;
  if (existsSync(join(target, 'index.d.ts'))) return `${specifier}/index.js`;
  return specifier;
}

export function rewriteDeclarationSpecifiers(source: string, fromFile: string): string {
  return source.replace(
    RELATIVE_SPECIFIER,
    (_match, keyword: string, quote: string, specifier: string) =>
      `${keyword}${quote}${resolveDeclarationSpecifier(fromFile, specifier)}${quote}`,
  );
}

function addNodeEsmExtensionsToDeclarations(distDir: string): void {
  for (const file of listFiles(distDir).filter((path) => path.endsWith('.d.ts'))) {
    const source = readFileSync(file, 'utf-8');
    const rewritten = rewriteDeclarationSpecifiers(source, file);
    if (rewritten !== source) writeFileSync(file, rewritten);
  }
}

function assertExportsBuilt(packageDir: string, manifest: PackageManifest): void {
  const missing = Object.values(manifest.exports)
    .flatMap((target) => [target.types, target.import])
    .filter((path) => !existsSync(resolve(packageDir, path)));
  if (missing.length > 0) {
    throw new Error(`${manifest.name}: exports point at missing files ${missing.join(', ')}`);
  }
}

async function buildPackage(packageDir: string): Promise<void> {
  const manifest = readManifest(packageDir);
  const distDir = join(packageDir, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  rmSync(join(packageDir, 'tsconfig.tsbuildinfo'), { force: true });
  emitDeclarations(packageDir);
  await bundleJavaScript(packageDir, sourceEntrypoints(packageDir, manifest));
  addNodeEsmExtensionsToDeclarations(distDir);
  assertExportsBuilt(packageDir, manifest);
  console.log(`built ${manifest.name} -> ${relative(process.cwd(), distDir) || 'dist'}`);
}

if (import.meta.main) {
  await buildPackage(resolve(process.argv[2] ?? process.cwd()));
}
