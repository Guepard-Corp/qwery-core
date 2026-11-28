import {
  type DriverRelease,
  FORMAT_VERSION,
  type RepositoryIndex,
  repositoryIndexSchema,
  signatureEnvelopeSchema,
  type TrustedKey,
} from './artifact-format';
import { SignatureError, type SigningKey, verifySignature } from './signing';

export class IndexError extends Error {
  override readonly name = 'IndexError';
}

const encoder = new TextEncoder();

export interface SignedIndex {
  readonly indexBytes: Uint8Array;
  readonly signatureBytes: Uint8Array;
}

function releaseKey(release: Pick<DriverRelease, 'driverId' | 'version'>): string {
  return `${release.driverId}@${release.version}`;
}

export function mergeReleases(
  existing: readonly DriverRelease[],
  added: readonly DriverRelease[],
): DriverRelease[] {
  const byKey = new Map(existing.map((release) => [releaseKey(release), release]));
  for (const release of added) {
    const previous = byKey.get(releaseKey(release));
    if (previous && previous.sha256 !== release.sha256) {
      throw new IndexError(
        `${releaseKey(release)} is already published with other contents; bump its version`,
      );
    }
    byKey.set(releaseKey(release), release);
  }
  return [...byKey.values()].sort((left, right) => releaseKey(left).localeCompare(releaseKey(right)));
}

export function signIndex(
  drivers: readonly DriverRelease[],
  signingKey: SigningKey,
  generatedAt: Date,
): SignedIndex {
  const index: RepositoryIndex = repositoryIndexSchema.parse({
    formatVersion: FORMAT_VERSION,
    generatedAt: generatedAt.toISOString(),
    drivers,
  });
  const indexBytes = encoder.encode(`${JSON.stringify(index, null, 2)}\n`);
  const signatureBytes = encoder.encode(`${JSON.stringify(signingKey.sign(indexBytes))}\n`);
  return { indexBytes, signatureBytes };
}

export function verifyIndex(signed: SignedIndex, trustedKeys: readonly TrustedKey[]): RepositoryIndex {
  let envelope: unknown;
  let index: unknown;
  try {
    envelope = JSON.parse(new TextDecoder().decode(signed.signatureBytes));
    index = JSON.parse(new TextDecoder().decode(signed.indexBytes));
  } catch {
    throw new IndexError('the repository index is not valid JSON');
  }
  const parsedEnvelope = signatureEnvelopeSchema.safeParse(envelope);
  if (!parsedEnvelope.success) throw new SignatureError('the repository index signature is malformed');
  verifySignature(signed.indexBytes, parsedEnvelope.data, trustedKeys);
  const parsedIndex = repositoryIndexSchema.safeParse(index);
  if (!parsedIndex.success) throw new IndexError('the repository index does not match the expected format');
  return parsedIndex.data;
}

function compareVersions(left: string, right: string): number {
  const [leftCore = '', leftPre] = left.split('-', 2);
  const [rightCore = '', rightPre] = right.split('-', 2);
  const leftParts = leftCore.split('.').map(Number);
  const rightParts = rightCore.split('.').map(Number);
  for (let position = 0; position < 3; position += 1) {
    const difference = (leftParts[position] ?? 0) - (rightParts[position] ?? 0);
    if (difference !== 0) return difference;
  }
  if (leftPre === rightPre) return 0;
  if (leftPre === undefined) return 1;
  if (rightPre === undefined) return -1;
  return leftPre.localeCompare(rightPre);
}

export function newestFirst<T extends { version: string }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => compareVersions(right.version, left.version));
}

export function selectRelease(
  index: RepositoryIndex,
  driverId: string,
  hostSdkApi: number,
): DriverRelease | undefined {
  const candidates = index.drivers.filter(
    (release) =>
      release.driverId === driverId && release.status === 'available' && release.sdkApi <= hostSdkApi,
  );
  return newestFirst(candidates)[0];
}

export function isWithdrawn(index: RepositoryIndex, driverId: string, version: string): boolean {
  return index.drivers.some(
    (release) =>
      release.driverId === driverId && release.version === version && release.status === 'withdrawn',
  );
}
