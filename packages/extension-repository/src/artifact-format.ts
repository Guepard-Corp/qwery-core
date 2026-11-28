import { z } from 'zod';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const DRIVER_ID = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RELATIVE_FILE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,255}$/;

export const FORMAT_VERSION = 1;

export const signatureEnvelopeSchema = z.object({
  algorithm: z.literal('ed25519'),
  keyId: z.string().min(1).max(64),
  signature: z.string().min(1).max(256),
});
export type SignatureEnvelope = z.infer<typeof signatureEnvelopeSchema>;

export const trustedKeySchema = z.object({
  keyId: z.string().min(1).max(64),
  publicKey: z.string().min(1).max(256),
});
export type TrustedKey = z.infer<typeof trustedKeySchema>;

export const manifestFileSchema = z.object({
  path: z.string().regex(RELATIVE_FILE),
  sha256: z.string().regex(SHA256_HEX),
  size: z.number().int().nonnegative(),
});
export type ManifestFile = z.infer<typeof manifestFileSchema>;

export const driverManifestSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  driverId: z.string().regex(DRIVER_ID),
  version: z.string().regex(VERSION),
  sdkApi: z.number().int().positive(),
  runtime: z.literal('node'),
  entry: z.string().regex(RELATIVE_FILE),
  files: z.array(manifestFileSchema).min(1),
});
export type DriverManifest = z.infer<typeof driverManifestSchema>;

export const driverReleaseSchema = z.object({
  driverId: z.string().regex(DRIVER_ID),
  version: z.string().regex(VERSION),
  sdkApi: z.number().int().positive(),
  runtime: z.literal('node'),
  extensionIds: z.array(z.string().min(1)).min(1),
  artifactPath: z.string().regex(RELATIVE_FILE),
  sha256: z.string().regex(SHA256_HEX),
  sizeBytes: z.number().int().positive(),
  status: z.enum(['available', 'withdrawn']),
});
export type DriverRelease = z.infer<typeof driverReleaseSchema>;

export const repositoryIndexSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  generatedAt: z.string().datetime(),
  drivers: z.array(driverReleaseSchema),
});
export type RepositoryIndex = z.infer<typeof repositoryIndexSchema>;

export const INDEX_FILE = 'index.json';
export const INDEX_SIGNATURE_FILE = 'index.sig.json';
export const MANIFEST_FILE = 'manifest.json';
export const MANIFEST_SIGNATURE_FILE = 'manifest.sig.json';
export const ARCHIVE_FILE = 'driver.tgz';

export function driverArtifactPath(driverId: string, version: string): string {
  return `drivers/${driverId}/${version}/${ARCHIVE_FILE}`;
}
