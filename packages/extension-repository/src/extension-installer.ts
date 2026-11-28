import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  driverArtifactPath,
  driverManifestSchema,
  INDEX_FILE,
  INDEX_SIGNATURE_FILE,
  MANIFEST_FILE,
  MANIFEST_SIGNATURE_FILE,
  type RepositoryIndex,
  type TrustedKey,
} from './artifact-format';
import { openDriverArtifact, type VerifiedDriverArtifact, verifyDriverFiles } from './driver-artifact';
import { isWithdrawn, newestFirst, selectRelease, verifyIndex } from './repository-index';
import {
  assertSupportedRepository,
  defaultFetcher,
  type RepositoryFetcher,
  RepositoryUnavailableError,
  repositoryFileUrl,
} from './repository-source';
import { sha256Hex } from './signing';

const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const KEPT_VERSIONS = 2;

export class DriverUnavailableError extends Error {
  override readonly name = 'DriverUnavailableError';
}

export interface InstalledDriver {
  readonly driverId: string;
  readonly version: string;
  readonly sdkApi: number;
  readonly entryPath: string;
}

export interface ExtensionInstallerOptions {
  readonly cacheDir: string;
  readonly repositoryUrl: string;
  readonly trustedKeys: readonly TrustedKey[];
  readonly hostSdkApi: number;
  readonly fetcher?: RepositoryFetcher;
  readonly now?: () => Date;
}

interface CachedIndex {
  readonly index: RepositoryIndex;
  readonly fetchedAt: number;
}

export class ExtensionInstaller {
  private readonly fetcher: RepositoryFetcher;
  private readonly now: () => Date;
  private readonly driversDir: string;
  private readonly indexDir: string;

  constructor(private readonly options: ExtensionInstallerOptions) {
    assertSupportedRepository(options.repositoryUrl);
    this.fetcher = options.fetcher ?? defaultFetcher;
    this.now = options.now ?? (() => new Date());
    this.driversDir = join(options.cacheDir, 'drivers');
    this.indexDir = join(options.cacheDir, 'index');
  }

  async ensureDriver(driverId: string): Promise<InstalledDriver> {
    const index = await this.freshIndexOrCached();
    const installed = await this.findInstalled(driverId, index);
    if (installed) return installed;
    if (!index)
      throw new DriverUnavailableError(`${driverId} is not installed and the repository is unreachable`);
    return this.downloadRelease(driverId, index);
  }

  async installArchive(archive: Uint8Array): Promise<InstalledDriver> {
    const artifact = openDriverArtifact(archive, this.options.trustedKeys);
    return this.store(artifact);
  }

  async update(): Promise<InstalledDriver[]> {
    const index = await this.refreshIndex();
    const driverIds = await this.installedDriverIds();
    const updated: InstalledDriver[] = [];
    for (const driverId of driverIds) {
      const release = selectRelease(index, driverId, this.options.hostSdkApi);
      if (!release) continue;
      const current = await this.findInstalled(driverId, index);
      updated.push(
        current?.version === release.version ? current : await this.downloadRelease(driverId, index),
      );
    }
    return updated;
  }

  async listInstalled(): Promise<InstalledDriver[]> {
    const index = (await this.readCachedIndex())?.index;
    const installed: InstalledDriver[] = [];
    for (const driverId of await this.installedDriverIds()) {
      const driver = await this.findInstalled(driverId, index);
      if (driver) installed.push(driver);
    }
    return installed;
  }

  async refreshIndex(): Promise<RepositoryIndex> {
    const [indexBytes, signatureBytes] = await Promise.all([
      this.fetcher(repositoryFileUrl(this.options.repositoryUrl, INDEX_FILE)),
      this.fetcher(repositoryFileUrl(this.options.repositoryUrl, INDEX_SIGNATURE_FILE)),
    ]);
    const index = verifyIndex({ indexBytes, signatureBytes }, this.options.trustedKeys);
    await mkdir(this.indexDir, { recursive: true, mode: 0o700 });
    await writeFile(join(this.indexDir, INDEX_FILE), indexBytes);
    await writeFile(join(this.indexDir, INDEX_SIGNATURE_FILE), signatureBytes);
    return index;
  }

  private async freshIndexOrCached(): Promise<RepositoryIndex | undefined> {
    const cached = await this.readCachedIndex();
    if (cached && this.now().getTime() - cached.fetchedAt < INDEX_MAX_AGE_MS) return cached.index;
    try {
      return await this.refreshIndex();
    } catch (error) {
      if (error instanceof RepositoryUnavailableError) return cached?.index;
      throw error;
    }
  }

  private async readCachedIndex(): Promise<CachedIndex | undefined> {
    const indexPath = join(this.indexDir, INDEX_FILE);
    if (!existsSync(indexPath)) return undefined;
    const [indexBytes, signatureBytes, metadata] = await Promise.all([
      readFile(indexPath),
      readFile(join(this.indexDir, INDEX_SIGNATURE_FILE)),
      stat(indexPath),
    ]);
    const index = verifyIndex({ indexBytes, signatureBytes }, this.options.trustedKeys);
    return { index, fetchedAt: metadata.mtimeMs };
  }

  private async downloadRelease(driverId: string, index: RepositoryIndex): Promise<InstalledDriver> {
    const release = selectRelease(index, driverId, this.options.hostSdkApi);
    if (!release) throw new DriverUnavailableError(`the repository has no compatible release of ${driverId}`);
    if (release.artifactPath !== driverArtifactPath(release.driverId, release.version)) {
      throw new DriverUnavailableError(`${driverId}@${release.version} points outside its repository path`);
    }
    const archive = await this.fetcher(repositoryFileUrl(this.options.repositoryUrl, release.artifactPath));
    if (archive.length !== release.sizeBytes || sha256Hex(archive) !== release.sha256) {
      throw new DriverUnavailableError(
        `${driverId}@${release.version} does not match the repository checksum`,
      );
    }
    const artifact = openDriverArtifact(archive, this.options.trustedKeys);
    if (artifact.manifest.driverId !== release.driverId || artifact.manifest.version !== release.version) {
      throw new DriverUnavailableError(`${driverId}@${release.version} holds another driver`);
    }
    return this.store(artifact);
  }

  private async store(
    artifact: VerifiedDriverArtifact & { manifestBytes: Uint8Array; signatureBytes: Uint8Array },
  ): Promise<InstalledDriver> {
    const { manifest } = artifact;
    if (manifest.sdkApi > this.options.hostSdkApi) {
      throw new DriverUnavailableError(
        `${manifest.driverId}@${manifest.version} needs extension API ${manifest.sdkApi}; this host has ${this.options.hostSdkApi}`,
      );
    }
    const target = join(this.driversDir, manifest.driverId, manifest.version);
    const staging = join(this.driversDir, `.staging-${randomBytes(8).toString('hex')}`);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      await writeFile(join(staging, MANIFEST_FILE), artifact.manifestBytes);
      await writeFile(join(staging, MANIFEST_SIGNATURE_FILE), artifact.signatureBytes);
      for (const file of artifact.files) {
        const path = join(staging, file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.bytes);
      }
      await rm(target, { recursive: true, force: true });
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await rename(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    await this.pruneOldVersions(manifest.driverId);
    return {
      driverId: manifest.driverId,
      version: manifest.version,
      sdkApi: manifest.sdkApi,
      entryPath: join(target, manifest.entry),
    };
  }

  private async installedDriverIds(): Promise<string[]> {
    if (!existsSync(this.driversDir)) return [];
    const entries = await readdir(this.driversDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  }

  private async installedVersions(driverId: string): Promise<string[]> {
    const dir = join(this.driversDir, driverId);
    if (!existsSync(dir)) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    const versions = entries.filter((entry) => entry.isDirectory()).map((entry) => ({ version: entry.name }));
    return newestFirst(versions).map((entry) => entry.version);
  }

  private async findInstalled(
    driverId: string,
    index: RepositoryIndex | undefined,
  ): Promise<InstalledDriver | undefined> {
    for (const version of await this.installedVersions(driverId)) {
      if (index && isWithdrawn(index, driverId, version)) continue;
      const verified = await this.verifyInstalled(driverId, version);
      if (verified && verified.sdkApi <= this.options.hostSdkApi) return verified;
    }
    return undefined;
  }

  private async verifyInstalled(driverId: string, version: string): Promise<InstalledDriver | undefined> {
    const dir = join(this.driversDir, driverId, version);
    try {
      const manifestBytes = await readFile(join(dir, MANIFEST_FILE));
      const signatureBytes = await readFile(join(dir, MANIFEST_SIGNATURE_FILE));
      const declared = driverManifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestBytes)));
      const files = new Map<string, Uint8Array>();
      for (const file of declared.files) files.set(file.path, await readFile(join(dir, file.path)));
      const { manifest } = verifyDriverFiles(manifestBytes, signatureBytes, files, this.options.trustedKeys);
      if (manifest.driverId !== driverId || manifest.version !== version) return undefined;
      return { driverId, version, sdkApi: manifest.sdkApi, entryPath: join(dir, manifest.entry) };
    } catch {
      return undefined;
    }
  }

  private async pruneOldVersions(driverId: string): Promise<void> {
    const versions = await this.installedVersions(driverId);
    for (const stale of versions.slice(KEPT_VERSIONS)) {
      await rm(join(this.driversDir, driverId, stale), { recursive: true, force: true });
    }
  }
}
