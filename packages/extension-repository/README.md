# @qwery/extension-repository

Signed, on-demand distribution of qwery datasource drivers. The CLI keeps the
metadata of every datasource (name, icon, configuration schema) in its binary
and downloads the driver code of a network datasource (PostgreSQL, MySQL,
ClickHouse) the first time it is used, like SQL clients fetch JDBC drivers.

## Repository layout

A repository is a static tree served over `https://`, from a directory
(`file://`), or over `http://` on loopback only:

```
index.json                                  every published driver release
index.sig.json                              Ed25519 signature of index.json
drivers/<driver-id>/<version>/driver.tgz    one artifact per release
```

`driver.tgz` is a deterministic tar.gz holding `manifest.json` (driver id,
version, extension API, entry, SHA-256 and size of every file),
`manifest.sig.json` (Ed25519 signature of the manifest) and `driver.js`, a
single ESM bundle of the driver with its third-party libraries inlined. The
bundles have no native code, so one artifact serves every platform.

## Verification

The client refuses to use anything it cannot verify:

1. `index.json` must carry a valid signature from a trusted key.
2. The downloaded `driver.tgz` must match the size and SHA-256 that the index
   lists for that release.
3. `manifest.json` must carry a valid signature from a trusted key, every file
   must match its manifest checksum, and no undeclared file may be present.
4. The manifest's extension API must not exceed the host's
   (`EXTENSION_SDK_API` in `@qwery/extension-sdk`).

Installed drivers are verified again from disk each time they are loaded. A
release marked `withdrawn` in the index is never installed, and a cached copy
of it is no longer loaded once the client has refreshed the index.

Trusted keys are the release keys pinned in `src/trusted-keys.ts`
(`RELEASE_TRUSTED_KEYS`), plus any `extensions.trustedKeys` set in
`~/.qwery/config.json`. A key id is the first 16 hex characters of the SHA-256
of the SPKI-encoded public key.

## Client behaviour (qwery CLI)

- Cache: `$QWERY_HOME/extensions` (default `~/.qwery/extensions`). It keeps the
  two newest versions of each driver.
- Index: refreshed when older than 24 hours. If the repository cannot be
  reached, the cached index is used.
- Offline: a driver that is already installed keeps working with no network.
  `qwery extensions install <driver.tgz>` installs an artifact copied by hand,
  and it is still signature-checked.
- Mirror: set `extensions.repository` in `~/.qwery/config.json` to a
  `file://` or `https://` URL that has the same layout.
- Commands: `qwery extensions list | update | install <driver-id | driver.tgz>`;
  `install <driver-id>` downloads a driver ahead of offline use.

## Building a repository

A driver is published on demand when its package declares it in `contributes`:

```json
"contributes": {
  "drivers": [{ "id": "mysql.default", "runtime": "node", "entry": "./src/driver.ts", "distribution": "on-demand" }],
  "datasources": [{ "id": "mysql", "drivers": ["mysql.default"] }]
}
```

The release version of a driver is its package `version`. Republishing a
version with different contents is refused, so any change to a driver means a
version bump.

```bash
bun run extensions:repository -- --out dist-extensions [--key <ed25519.pem>]
```

The builder bundles each on-demand driver, signs the manifests and the index,
adds the new releases to an existing `index.json` in the output directory,
and keeps the older releases.

### Local development

```bash
bun run extensions:dev-key -- --trust --repository file://$PWD/dist-extensions/
bun run extensions:repository
```

The first command creates `.keys/extensions-signing.pem` (gitignored, mode
0600) if it does not exist yet. It then trusts its public key in the local
`~/.qwery/config.json` (or `$QWERY_HOME`) and points the CLI at the local
directory. The private key never leaves the machine and is never committed.

### Release pipeline

The release pipeline signs with the release key and never with a developer key:

- The Ed25519 private key (PKCS#8 PEM) lives in the pipeline's secret store.
  The job writes it to a temporary file with mode 0600, passes its path in
  `QWERY_EXTENSIONS_SIGNING_KEY_FILE`, and deletes the file when it ends.
- The job first downloads the published `index.json` into the output
  directory, so earlier releases stay listed. It then runs
  `bun run extensions:repository` and uploads `index.json`, `index.sig.json`
  and the new `drivers/` paths to the repository bucket served at
  `DEFAULT_REPOSITORY_URL`.
- The release public key is committed in `RELEASE_TRUSTED_KEYS`. A public key
  is not a secret.
- To rotate the key, ship a CLI that trusts both the old and the new keys,
  switch the pipeline to the new key, and drop the old key one release later.
  The cadence is yearly.
