import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { createDriverArtifact, openDriverArtifact } from '../driver-artifact';
import {
  generateSigningKeyPem,
  SignatureError,
  sha256Hex,
  signingKeyFromPem,
  trustedKeyFromPem,
  verifySignature,
} from '../signing';
import { ArchiveError, packTarGz, unpackTarGz } from '../tar-archive';

const encoder = new TextEncoder();
const pem = generateSigningKeyPem();
const signingKey = signingKeyFromPem(pem);
const trusted = [trustedKeyFromPem(pem)];
const driverSource = encoder.encode('export const driverFactory = () => ({});\n');

function artifact(overrides: Partial<Parameters<typeof createDriverArtifact>[0]> = {}): Uint8Array {
  return createDriverArtifact(
    {
      driverId: 'postgresql.default',
      version: '1.2.3',
      sdkApi: 1,
      entry: 'driver.js',
      files: [{ path: 'driver.js', bytes: driverSource }],
      ...overrides,
    },
    signingKey,
  );
}

describe('signing', () => {
  test('a signature verifies with the matching trusted key', () => {
    const payload = encoder.encode('payload');
    expect(() => verifySignature(payload, signingKey.sign(payload), trusted)).not.toThrow();
  });

  test('a signature from an unknown key is refused', () => {
    const payload = encoder.encode('payload');
    const otherKey = signingKeyFromPem(generateSigningKeyPem());
    expect(() => verifySignature(payload, otherKey.sign(payload), trusted)).toThrow(SignatureError);
  });

  test('a tampered payload is refused', () => {
    const envelope = signingKey.sign(encoder.encode('payload'));
    expect(() => verifySignature(encoder.encode('payloaD'), envelope, trusted)).toThrow(SignatureError);
  });

  test('a trusted key whose id does not match its public key is refused', () => {
    const payload = encoder.encode('payload');
    const otherPublicKey = trustedKeyFromPem(generateSigningKeyPem()).publicKey;
    const forged = [{ keyId: signingKey.keyId, publicKey: otherPublicKey }];
    expect(() => verifySignature(payload, signingKey.sign(payload), forged)).toThrow(SignatureError);
  });
});

describe('tar archive', () => {
  test('packing is deterministic and round-trips', () => {
    const entries = [
      { path: 'b.js', bytes: encoder.encode('b') },
      { path: 'a/c.txt', bytes: new Uint8Array(1500).fill(7) },
    ];
    const first = packTarGz(entries);
    expect(sha256Hex(packTarGz([...entries].reverse()))).toBe(sha256Hex(first));
    expect(unpackTarGz(first).map((entry) => [entry.path, entry.bytes.length])).toEqual([
      ['a/c.txt', 1500],
      ['b.js', 1],
    ]);
  });

  test('a path escaping the archive is refused', () => {
    const tar = new Uint8Array(gzipSync(Buffer.from(unpackableTraversal())));
    expect(() => unpackTarGz(tar)).toThrow(ArchiveError);
  });

  test('garbage is refused', () => {
    expect(() => unpackTarGz(encoder.encode('not a tarball'))).toThrow(ArchiveError);
  });
});

function unpackableTraversal(): Uint8Array {
  const good = packTarGz([{ path: 'xx/evil.js', bytes: encoder.encode('x') }]);
  const tar = new Uint8Array(Bun.gunzipSync(good));
  tar.set(encoder.encode('../evil.js'), 0);
  const header = tar.subarray(0, 512);
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.set(encoder.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
  return tar;
}

describe('driver artifact', () => {
  test('a signed artifact opens with its manifest and files', () => {
    const opened = openDriverArtifact(artifact(), trusted);
    expect(opened.manifest.driverId).toBe('postgresql.default');
    expect(opened.manifest.version).toBe('1.2.3');
    expect(opened.files.map((file) => file.path)).toEqual(['driver.js']);
    expect(opened.manifest.files[0]?.sha256).toBe(sha256Hex(driverSource));
  });

  test('an artifact whose file was swapped after signing is refused', () => {
    const entries = unpackTarGz(artifact()).map((entry) =>
      entry.path === 'driver.js' ? { ...entry, bytes: encoder.encode('export const evil = 1;') } : entry,
    );
    expect(() => openDriverArtifact(packTarGz(entries), trusted)).toThrow(ArchiveError);
  });

  test('an artifact with an undeclared extra file is refused', () => {
    const entries = [...unpackTarGz(artifact()), { path: 'extra.js', bytes: encoder.encode('1') }];
    expect(() => openDriverArtifact(packTarGz(entries), trusted)).toThrow(ArchiveError);
  });

  test('an artifact signed by an untrusted key is refused', () => {
    const otherPem = generateSigningKeyPem();
    expect(() => openDriverArtifact(artifact(), [trustedKeyFromPem(otherPem)])).toThrow(SignatureError);
  });

  test('an artifact without a manifest is refused', () => {
    expect(() =>
      openDriverArtifact(packTarGz([{ path: 'driver.js', bytes: driverSource }]), trusted),
    ).toThrow(ArchiveError);
  });

  test('an entry that is not among the files is refused at creation', () => {
    expect(() => artifact({ entry: 'missing.js' })).toThrow(ArchiveError);
  });
});
