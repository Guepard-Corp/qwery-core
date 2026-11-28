import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rewriteDeclarationSpecifiers } from './build-package';

const dist = mkdtempSync(join(tmpdir(), 'qwery-build-package-'));
mkdirSync(join(dist, 'ports'));
writeFileSync(join(dist, 'query-result.d.ts'), '');
writeFileSync(join(dist, 'ports', 'index.d.ts'), '');
const indexFile = join(dist, 'index.d.ts');

afterAll(() => rmSync(dist, { recursive: true, force: true }));

describe('rewriteDeclarationSpecifiers', () => {
  test('adds .js to a relative import of a sibling declaration file', () => {
    const rewritten = rewriteDeclarationSpecifiers("export * from './query-result';", indexFile);
    expect(rewritten).toBe("export * from './query-result.js';");
  });

  test('points a directory import at its index.js', () => {
    const rewritten = rewriteDeclarationSpecifiers(
      'import type { Port } from "./ports";\nexport type X = import("./ports").Port;',
      indexFile,
    );
    expect(rewritten).toBe(
      'import type { Port } from "./ports/index.js";\nexport type X = import("./ports/index.js").Port;',
    );
  });

  test('leaves package specifiers and unresolvable relative paths unchanged', () => {
    const source = "import { z } from 'zod';\nexport * from './missing';";
    expect(rewriteDeclarationSpecifiers(source, indexFile)).toBe(source);
  });
});
