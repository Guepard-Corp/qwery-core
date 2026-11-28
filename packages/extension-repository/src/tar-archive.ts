import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK = 512;
const MAX_ENTRIES = 256;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

export class ArchiveError extends Error {
  override readonly name = 'ArchiveError';
}

export interface ArchiveEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

function writeString(header: Uint8Array, offset: number, length: number, value: string): void {
  const encoded = new TextEncoder().encode(value);
  if (encoded.length > length) throw new ArchiveError(`archive field too long: ${value}`);
  header.set(encoded, offset);
}

function writeOctal(header: Uint8Array, offset: number, length: number, value: number): void {
  writeString(header, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

function headerOf(entry: ArchiveEntry): Uint8Array {
  const header = new Uint8Array(BLOCK);
  writeString(header, 0, 100, entry.path);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.bytes.length);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  writeString(header, 257, 6, 'ustar\0');
  writeString(header, 263, 2, '00');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeString(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

function paddingOf(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

export function packTarGz(entries: readonly ArchiveEntry[]): Uint8Array {
  const sorted = [...entries].sort((left, right) => left.path.localeCompare(right.path));
  const parts: Uint8Array[] = [];
  for (const entry of sorted) {
    parts.push(headerOf(entry), entry.bytes, new Uint8Array(paddingOf(entry.bytes.length)));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

function readString(block: Uint8Array, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end === -1 ? field : field.subarray(0, end)).trim();
}

function isSafePath(path: string): boolean {
  return path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..');
}

export function unpackTarGz(archive: Uint8Array): ArchiveEntry[] {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    throw new ArchiveError('the archive is not a valid gzip stream or is too large');
  }
  const entries: ArchiveEntry[] = [];
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) return entries;
    const path = readString(header, 0, 100);
    const type = header[156];
    const size = Number.parseInt(readString(header, 124, 12) || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new ArchiveError(`invalid size for ${path}`);
    if (type !== 0x30 && type !== 0) throw new ArchiveError(`unsupported archive entry type for ${path}`);
    if (!isSafePath(path)) throw new ArchiveError(`unsafe path in archive: ${path}`);
    const start = offset + BLOCK;
    if (start + size > tar.length) throw new ArchiveError(`truncated entry ${path}`);
    entries.push({ path, bytes: tar.slice(start, start + size) });
    if (entries.length > MAX_ENTRIES) throw new ArchiveError('too many entries in archive');
    offset = start + size + paddingOf(size);
  }
  throw new ArchiveError('the archive has no end marker');
}
