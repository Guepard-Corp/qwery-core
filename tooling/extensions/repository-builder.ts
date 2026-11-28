import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  createDriverArtifact,
  type DriverRelease,
  driverArtifactPath,
  INDEX_FILE,
  INDEX_SIGNATURE_FILE,
  mergeReleases,
  repositoryIndexSchema,
  type SigningKey,
  sha256Hex,
  signIndex,
} from '@qwery/extension-repository';
import { EXTENSION_SDK_API } from '@qwery/extension-sdk';

export interface OnDemandDriver {
  readonly packageDir: string;
  readonly driverId: string;
  readonly version: string;
  readonly entrySource: string;
  readonly extensionIds: readonly string[];
}

interface ContributedDriver {
  id: string;
  entry?: string;
  distribution?: string;
}

interface ContributedDatasource {
  id: string;
  drivers?: string[];
}

interface ExtensionManifest {
  version: string;
  contributes?: { drivers?: ContributedDriver[]; datasources?: ContributedDatasource[] };
}

export type DriverBundler = (entrySource: string) => Promise<Uint8Array>;

export function listOnDemandDrivers(extensionsDir: string): OnDemandDriver[] {
  return readdirSync(extensionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(extensionsDir, entry.name, 'package.json')))
    .flatMap((entry) => {
      const packageDir = join(extensionsDir, entry.name);
      const manifest = JSON.parse(
        readFileSync(join(packageDir, 'package.json'), 'utf-8'),
      ) as ExtensionManifest;
      const datasources = manifest.contributes?.datasources ?? [];
      return (manifest.contributes?.drivers ?? [])
        .filter((driver) => driver.distribution === 'on-demand')
        .map((driver) => {
          const extensionIds = datasources
            .filter((datasource) => datasource.drivers?.includes(driver.id))
            .map((datasource) => datasource.id);
          if (!driver.entry) throw new Error(`${driver.id} declares no entry`);
          if (extensionIds.length === 0) throw new Error(`${driver.id} serves no datasource`);
          return {
            packageDir,
            driverId: driver.id,
            version: manifest.version,
            entrySource: resolve(packageDir, driver.entry),
            extensionIds,
          };
        });
    })
    .sort((left, right) => left.driverId.localeCompare(right.driverId));
}

export const bunDriverBundler: DriverBundler = async (entrySource) => {
  const result = await Bun.build({
    entrypoints: [entrySource],
    target: 'bun',
    format: 'esm',
    minify: true,
    external: ['pg-native', 'pg-cloudflare'],
  });
  const output = result.outputs[0];
  if (!result.success || !output || result.outputs.length !== 1) {
    throw new Error(`bundling ${entrySource} failed: ${result.logs.map(String).join('\n')}`);
  }
  return new Uint8Array(await output.arrayBuffer());
};

function writeIfAbsent(path: string, contents: Uint8Array): void {
  try {
    writeFileSync(path, contents, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function readExistingReleases(outDir: string): DriverRelease[] {
  const indexPath = join(outDir, INDEX_FILE);
  if (!existsSync(indexPath)) return [];
  return repositoryIndexSchema.parse(JSON.parse(readFileSync(indexPath, 'utf-8'))).drivers;
}

export interface BuildRepositoryOptions {
  readonly drivers: readonly OnDemandDriver[];
  readonly outDir: string;
  readonly signingKey: SigningKey;
  readonly bundle: DriverBundler;
  readonly now: Date;
}

export async function buildRepository(options: BuildRepositoryOptions): Promise<DriverRelease[]> {
  const releases: DriverRelease[] = [];
  for (const driver of options.drivers) {
    const driverSource = await options.bundle(driver.entrySource);
    const archive = createDriverArtifact(
      {
        driverId: driver.driverId,
        version: driver.version,
        sdkApi: EXTENSION_SDK_API,
        entry: 'driver.js',
        files: [{ path: 'driver.js', bytes: driverSource }],
      },
      options.signingKey,
    );
    const artifactPath = driverArtifactPath(driver.driverId, driver.version);
    releases.push({
      driverId: driver.driverId,
      version: driver.version,
      sdkApi: EXTENSION_SDK_API,
      runtime: 'node',
      extensionIds: [...driver.extensionIds],
      artifactPath,
      sha256: sha256Hex(archive),
      sizeBytes: archive.length,
      status: 'available',
    });
    const target = join(options.outDir, artifactPath);
    mkdirSync(dirname(target), { recursive: true });
    writeIfAbsent(target, archive);
  }
  const merged = mergeReleases(readExistingReleases(options.outDir), releases);
  for (const release of releases) {
    const stored = readFileSync(join(options.outDir, release.artifactPath));
    if (sha256Hex(stored) !== release.sha256) {
      throw new Error(`${release.driverId}@${release.version} is already published with other contents`);
    }
  }
  const signed = signIndex(merged, options.signingKey, options.now);
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(join(options.outDir, INDEX_FILE), signed.indexBytes);
  writeFileSync(join(options.outDir, INDEX_SIGNATURE_FILE), signed.signatureBytes);
  return merged;
}
