import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class RepositoryUnavailableError extends Error {
  override readonly name = 'RepositoryUnavailableError';
}

export type RepositoryFetcher = (url: URL) => Promise<Uint8Array>;

export function repositoryFileUrl(repositoryUrl: string, relativePath: string): URL {
  const base = repositoryUrl.endsWith('/') ? repositoryUrl : `${repositoryUrl}/`;
  const url = new URL(relativePath, base);
  if (!url.href.startsWith(new URL(base).href)) {
    throw new RepositoryUnavailableError(`${relativePath} escapes the repository`);
  }
  return url;
}

export function assertSupportedRepository(repositoryUrl: string): URL {
  let url: URL;
  try {
    url = new URL(repositoryUrl);
  } catch {
    throw new RepositoryUnavailableError(`not a URL: ${repositoryUrl}`);
  }
  if (url.protocol === 'https:' || url.protocol === 'file:') return url;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return url;
  throw new RepositoryUnavailableError(
    'an extension repository must be https://, file:// or http on loopback',
  );
}

export const defaultFetcher: RepositoryFetcher = async (url) => {
  if (url.protocol === 'file:') {
    try {
      return new Uint8Array(await readFile(fileURLToPath(url)));
    } catch {
      throw new RepositoryUnavailableError(`cannot read ${url.href}`);
    }
  }
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new RepositoryUnavailableError(`cannot reach ${url.origin}`);
  }
  if (!response.ok) throw new RepositoryUnavailableError(`${url.href} answered ${response.status}`);
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > MAX_DOWNLOAD_BYTES) throw new RepositoryUnavailableError(`${url.href} is too large`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new RepositoryUnavailableError(`${url.href} is too large`);
  return bytes;
};
