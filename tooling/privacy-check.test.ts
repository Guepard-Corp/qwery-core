import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectFindings, type Finding, PATHS } from './privacy-check';

const root = resolve(import.meta.dir, '..');
const realSource = (rel: string) => readFileSync(resolve(root, rel), 'utf-8');

/** A loader that serves the real tree except for the paths overridden here. */
function loaderWith(overrides: Partial<Record<string, string>>): (rel: string) => string {
  return (rel) => overrides[rel] ?? realSource(rel);
}

/** Tamper one real source by string-replacement, leaving every other file intact. */
function tamper(rel: string, replace: (src: string) => string): (r: string) => string {
  return loaderWith({ [rel]: replace(realSource(rel)) });
}

const rules = (findings: Finding[]) => findings.map((f) => f.rule);

describe('privacy-check static invariants', () => {
  // Happy path: the real tree must satisfy every invariant (regression guard —
  // this is exactly what pre-push/CI asserts).
  test('the committed tree has zero privacy findings', () => {
    expect(collectFindings(realSource)).toEqual([]);
  });

  describe('AgentCompute over DuckDB (agent-compute.ts)', () => {
    test('flags a runSql that skips the shape validator', () => {
      const findings = collectFindings(
        tamper(PATHS.agentComputeDuckdb, (src) =>
          src.replace('validateAgentQuery(statement, shape)', '{ ok: true as const }'),
        ),
      );
      expect(rules(findings)).toContain('agent-compute.groups-validator');
    });

    test('flags a runSql that validates only after executing', () => {
      const findings = collectFindings(
        tamper(PATHS.agentComputeDuckdb, (src) =>
          src
            .replace(
              'const query = validateAgentQuery(statement, shape);',
              'const early = await compute.runSql(statement);\n      const query = validateAgentQuery(statement, shape);',
            )
            .replace(
              'const result = await withRedactedErrors(() => compute.runSql(bounded));',
              'const result = early;',
            ),
        ),
      );
      expect(rules(findings)).toContain('agent-compute.groups-validator');
    });

    test('flags a runSql that returns without checking the answer size', () => {
      const findings = collectFindings(
        tamper(PATHS.agentComputeDuckdb, (src) =>
          src.replace('validateAgentAnswer(answer, shape, statement)', '{ ok: true }'),
        ),
      );
      expect(rules(findings)).toContain('agent-compute.answer-size');
    });

    test('flags engine errors that are not redacted', () => {
      const findings = collectFindings(
        tamper(PATHS.agentComputeDuckdb, (src) => src.replaceAll('redactLiterals(', 'String(')),
      );
      expect(rules(findings)).toContain('agent-compute.redacted-errors');
    });
  });

  describe('audit toolset (db-audit.ts)', () => {
    test('flags an audit tool reading a non-catalog (user) relation', () => {
      const findings = collectFindings(
        tamper(PATHS.dbAudit, (src) =>
          src.replace(
            "qualifyTable(compute, 'pg_catalog', 'pg_settings')",
            "qualifyTable(compute, 'public', 'orders')",
          ),
        ),
      );
      expect(rules(findings)).toContain('audit.catalog-only');
    });

    // Edge: a real catalog that is simply not on the allowlist is still flagged —
    // widening the upstream surface must be a deliberate allowlist edit.
    test('flags a catalog relation that is not on the allowlist', () => {
      const findings = collectFindings(
        tamper(PATHS.dbAudit, (src) =>
          src.replace(
            "qualifyTable(compute, 'pg_catalog', 'pg_settings')",
            "qualifyTable(compute, 'pg_catalog', 'pg_class')",
          ),
        ),
      );
      expect(rules(findings)).toContain('audit.catalog-only');
    });

    test('flags raw native SQL execution that is not an allowlisted constant', () => {
      const findings = collectFindings(
        tamper(PATHS.dbAudit, (src) =>
          src.replace(
            'runSqlOnSourcePostgres(url, BLOAT_SUMMARY_SQL_PG)',
            'runSqlOnSourcePostgres(url, userSql)',
          ),
        ),
      );
      expect(rules(findings)).toContain('audit.native-sql-allowlist');
    });

    test('flags a second compute.runSql call that escapes the safeRun guard', () => {
      const findings = collectFindings(
        tamper(
          PATHS.dbAudit,
          (src) => `${src}\nfunction _leak(): unknown { return compute.runSql('SELECT * FROM orders'); }\n`,
        ),
      );
      expect(rules(findings)).toContain('audit.compute-guarded');
    });

    test('flags SELECT * in a native bloat constant', () => {
      const findings = collectFindings(
        tamper(PATHS.dbAudit, (src) =>
          src.replace('SELECT pg_database_size(current_database()) AS database_bytes', 'SELECT *'),
        ),
      );
      expect(rules(findings)).toContain('audit.bloat-constants-catalog-only');
    });
  });

  describe('native plan path (pg-native.ts)', () => {
    test('flags an EXPLAIN prefix that is not actually EXPLAIN', () => {
      const findings = collectFindings(
        tamper(PATHS.pgNative, (src) =>
          src.replace("'EXPLAIN (FORMAT JSON, BUFFERS)'", "'SELECT 1 -- not a plan'"),
        ),
      );
      expect(rules(findings)).toContain('pg-native.explain-plan-only');
    });

    test('flags a missing read-only session guard on the raw native executor', () => {
      const findings = collectFindings(
        tamper(PATHS.pgNative, (src) =>
          src.replace(
            "await client.query('SET default_transaction_read_only = on');\n    const res = await client.query(sql);",
            'const res = await client.query(sql);',
          ),
        ),
      );
      expect(rules(findings)).toContain('pg-native.read-only-session');
    });
  });

  // The refactor must not regress the original tools.ts / present guards.
  test.each<[string, (src: string) => string, string]>([
    [
      'drops the shape validator',
      (src) => src.replace('ensureAllowed(validateAgentQuery(statement, shape));', ''),
      'runQuery.aggregate-validator',
    ],
    [
      'drops the answer check',
      (src) => src.replace('ensureAllowed(validateAgentAnswer(answer, shape, statement));', ''),
      'runQuery.aggregate-validator',
    ],
    [
      'bypasses the turn shape',
      (src) =>
        src.replace(
          'runShapedQuery(queryCompute, sql, shape)',
          "runShapedQuery(queryCompute, sql, { shape: 'aggregate' })",
        ),
      'runQuery.aggregate-validator',
    ],
    [
      'accepts several aggregate rows',
      (src) => src.replace("shape.shape === 'aggregate' && result.rows.length !== 1", 'false'),
      'runQuery.single-row',
    ],
  ])('flags a CLI runQuery that %s', (_label, replace, rule) => {
    expect(rules(collectFindings(tamper(PATHS.tools, replace)))).toContain(rule);
  });

  describe('server tool profile', () => {
    test('flags a runQuery that reaches AgentCompute without the shape validator', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) =>
          src.replace(
            /const check = validateAgentQuery\(sql, shape\);\s*if \(!check\.ok\) throw new AgentQueryRejectedError\(check\);/,
            '',
          ),
        ),
      );
      expect(rules(findings)).toContain('server.runQuery.validate-first');
    });

    test('accepts the level-A aggregate validator on the server path', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) =>
          src.replace('validateAgentQuery(sql, shape)', 'validateAggregateOnly(sql)'),
        ),
      );
      expect(rules(findings)).not.toContain('server.runQuery.validate-first');
    });

    test('flags a runQuery that returns the answer without checking its size', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) =>
          src.replace(
            /const verdict = validateAgentAnswer\(answer, shape, sql\);\s*if \(!verdict\.ok\) throw new AgentQueryRejectedError\(verdict\);/,
            '',
          ),
        ),
      );
      expect(rules(findings)).toContain('server.runQuery.answer-checked');
    });

    test.each<[string, string, (src: string) => string]>([
      [
        'a turn shape without the detector',
        'modelVisibility',
        (src) => src.replace('...detectSensitiveColumns(', '...('),
      ],
      [
        'a resolver that keeps level B without a catalog',
        'serverTools',
        (src) =>
          src.replace(
            'if (!columns) return resultShapeFor(strictTurnOf(ctx));',
            'if (!columns) return resultShapeFor(ctx);',
          ),
      ],
      [
        'a runQuery shape built without the catalog',
        'serverTools',
        (src) => src.replace('const shape = await shapeOfTurn();', 'const shape = resultShapeFor(ctx);'),
      ],
    ])('flags %s', (_label, path, replace) => {
      const findings = collectFindings(tamper(PATHS[path as keyof typeof PATHS], replace));
      expect(rules(findings)).toContain('server.runQuery.detected-sensitivity');
    });

    test('flags a domain toPresentOutput that carries rows', () => {
      const findings = collectFindings(
        tamper(PATHS.modelVisibility, (src) =>
          src.replace('rowCount: reference.rowCount }', 'rowCount: reference.rowCount, rows: [] }'),
        ),
      );
      expect(rules(findings)).toContain('domain.present.row-count-only');
    });

    test('flags a present without a model output mapping', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) => src.replace(/toModelOutput:[\s\S]*?\}\),\n/, '')),
      );
      expect(rules(findings)).toContain('server.present.model-output');
    });

    test('flags a present model output that carries rows', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) =>
          src.replace(
            'return toPresentOutput(output);',
            "return { ok: true, rowCount: output.rowCount, rows: 'rows' in output ? output.rows : [] };",
          ),
        ),
      );
      expect(rules(findings)).toContain('server.present.row-count-only');
    });

    test('flags an extra row-carrying return next to toPresentOutput', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) =>
          src.replace(
            "if ('ok' in output) return output;",
            "if ('ok' in output) return output;\n  if (output.kind === 'local') return { ok: true, rows: output.rows };",
          ),
        ),
      );
      expect(rules(findings)).toContain('server.present.row-count-only');
    });

    test('flags host tools in the server profile', () => {
      const findings = collectFindings(
        tamper(PATHS.serverTools, (src) => `import { runBash } from './system-tools';\n${src}`),
      );
      expect(rules(findings)).toContain('server.no-host-tools');
    });
  });
});
