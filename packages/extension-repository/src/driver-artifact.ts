import {
  type DriverManifest,
  driverManifestSchema,
  FORMAT_VERSION,
  MANIFEST_FILE,
  MANIFEST_SIGNATURE_FILE,
  signatureEnvelopeSchema,
  type TrustedKey,
} from './artifact-format';
import { SignatureError, type SigningKey, sha256Hex, verifySignature } from './signing';
import { type ArchiveEntry, ArchiveError, packTarGz, unpackTarGz } from './tar-archive';

export interface DriverArtifactInput {
  readonly driverId: string;
  readonly version: string;
  readonly sdkApi: number;
  readonly entry: string;
  readonly files: readonly ArchiveEntry[];
}

export interface VerifiedDriverArtifact {
  readonly manifest: DriverManifest;
  readonly files: readonly ArchiveEntry[];
}

const encoder = new TextEncoder();

function parseJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ArchiveError(`${what} is not valid JSON`);
  }
}

export function createDriverArtifact(input: DriverArtifactInput, signingKey: SigningKey): Uint8Array {
  const manifest = driverManifestSchema.parse({
    formatVersion: FORMAT_VERSION,
    driverId: input.driverId,
    version: input.version,
    sdkApi: input.sdkApi,
    runtime: 'node',
    entry: input.entry,
    files: [...input.files]
      .sort((left, right) => left.path.localeCompare(right.path))
      .map((file) => ({ path: file.path, sha256: sha256Hex(file.bytes), size: file.bytes.length })),
  });
  if (!manifest.files.some((file) => file.path === manifest.entry)) {
    throw new ArchiveError(`the entry ${manifest.entry} is not among the artifact files`);
  }
  const manifestBytes = encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
  const signatureBytes = encoder.encode(`${JSON.stringify(signingKey.sign(manifestBytes))}\n`);
  return packTarGz([
    { path: MANIFEST_FILE, bytes: manifestBytes },
    { path: MANIFEST_SIGNATURE_FILE, bytes: signatureBytes },
    ...input.files,
  ]);
}

export function verifyDriverFiles(
  manifestBytes: Uint8Array,
  signatureBytes: Uint8Array,
  filesByPath: ReadonlyMap<string, Uint8Array>,
  trustedKeys: readonly TrustedKey[],
): VerifiedDriverArtifact {
  const envelope = signatureEnvelopeSchema.safeParse(parseJson(signatureBytes, 'the manifest signature'));
  if (!envelope.success) throw new SignatureError('the manifest signature is malformed');
  verifySignature(manifestBytes, envelope.data, trustedKeys);
  const manifest = driverManifestSchema.safeParse(parseJson(manifestBytes, 'the manifest'));
  if (!manifest.success) throw new ArchiveError('the manifest does not match the expected format');
  const files: ArchiveEntry[] = [];
  for (const declared of manifest.data.files) {
    const bytes = filesByPath.get(declared.path);
    if (!bytes) throw new ArchiveError(`the artifact misses ${declared.path}`);
    if (bytes.length !== declared.size || sha256Hex(bytes) !== declared.sha256) {
      throw new ArchiveError(`${declared.path} does not match its manifest checksum`);
    }
    files.push({ path: declared.path, bytes });
  }
  const declaredPaths = new Set(manifest.data.files.map((file) => file.path));
  const undeclared = [...filesByPath.keys()].filter((path) => !declaredPaths.has(path));
  if (undeclared.length > 0)
    throw new ArchiveError(`the artifact holds undeclared files: ${undeclared.join(', ')}`);
  if (!declaredPaths.has(manifest.data.entry)) {
    throw new ArchiveError(`the entry ${manifest.data.entry} is not among the artifact files`);
  }
  return { manifest: manifest.data, files };
}

export function openDriverArtifact(
  archive: Uint8Array,
  trustedKeys: readonly TrustedKey[],
): VerifiedDriverArtifact & { readonly manifestBytes: Uint8Array; readonly signatureBytes: Uint8Array } {
  const entries = unpackTarGz(archive);
  const byPath = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (byPath.has(entry.path)) throw new ArchiveError(`duplicate entry ${entry.path}`);
    byPath.set(entry.path, entry.bytes);
  }
  const manifestBytes = byPath.get(MANIFEST_FILE);
  const signatureBytes = byPath.get(MANIFEST_SIGNATURE_FILE);
  if (!manifestBytes || !signatureBytes) throw new ArchiveError('the artifact has no signed manifest');
  byPath.delete(MANIFEST_FILE);
  byPath.delete(MANIFEST_SIGNATURE_FILE);
  return {
    ...verifyDriverFiles(manifestBytes, signatureBytes, byPath, trustedKeys),
    manifestBytes,
    signatureBytes,
  };
}
