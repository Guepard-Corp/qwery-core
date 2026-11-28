import { describe, expect, test } from 'bun:test';
import type { ColumnClassification, ModelVisibility } from '../agent-contracts';
import { ENGINE_ERROR_SENTENCES, type EngineErrorCode, ModelSafeError } from '../model-safe-error';
import {
  clampMaxGroups,
  clampMinGroupSize,
  effectiveVisibility,
  redactLiterals,
  toAgentResultShape,
  toDescribeOutput,
  toModelError,
  toModelOutput,
  toPresentOutput,
  turnResultShape,
} from '../model-visibility';

const grouped = (maxGroups = 20, minGroupSize = 5): ModelVisibility => ({
  level: 'B',
  maxGroups,
  minGroupSize,
});
const strict = (maxGroups = 20, minGroupSize = 5): ModelVisibility => ({
  level: 'A',
  maxGroups,
  minGroupSize,
});

describe('effectiveVisibility', () => {
  test('keeps the organization level when nothing narrows it', () => {
    expect(effectiveVisibility(grouped(30))).toEqual(grouped(30));
  });

  test('a strict project narrows a grouped organization', () => {
    expect(effectiveVisibility(grouped(), strict())).toEqual(strict());
  });

  test('a grouped datasource cannot widen a strict organization', () => {
    expect(effectiveVisibility(strict(), grouped(), grouped()).level).toBe('A');
  });

  test('the smallest maxGroups wins across every scope', () => {
    expect(effectiveVisibility(grouped(50), grouped(40), [grouped(80), grouped(10)])).toEqual(grouped(10));
  });

  test('one strict datasource among several makes the turn strict', () => {
    expect(effectiveVisibility(grouped(), undefined, [grouped(), strict()]).level).toBe('A');
  });

  test('maxGroups is clamped to 1..100', () => {
    expect(effectiveVisibility(grouped(500)).maxGroups).toBe(100);
    expect(effectiveVisibility(grouped(0)).maxGroups).toBe(1);
  });
});

describe('clampMaxGroups', () => {
  test.each<[number | undefined, number]>([
    [undefined, 20],
    [Number.NaN, 20],
    [Number.POSITIVE_INFINITY, 20],
    [-3, 1],
    [7.9, 7],
    [100, 100],
  ])('%p -> %p', (input, expected) => {
    expect(clampMaxGroups(input)).toBe(expected);
  });
});

describe('toAgentResultShape', () => {
  const classifications: ColumnClassification[] = [
    { datasourceId: 'd', table: 'customers', column: 'email', sensitive: true, reason: 'detector' },
    { datasourceId: 'd', table: 'customers', column: 'region', sensitive: false, reason: 'user' },
  ];

  test('level A asks for one aggregate row and carries the sensitive columns', () => {
    expect(toAgentResultShape(strict(), classifications)).toEqual({
      shape: 'aggregate',
      sensitiveColumns: ['customers.email'],
    });
  });

  test('level A without a sensitive column carries no list', () => {
    expect(toAgentResultShape(strict(), [])).toEqual({ shape: 'aggregate' });
  });

  test('level B carries maxGroups and only the sensitive columns', () => {
    expect(toAgentResultShape(grouped(5), classifications)).toEqual({
      shape: 'groups',
      maxGroups: 5,
      minGroupSize: 5,
      sensitiveColumns: ['customers.email'],
    });
  });
});

describe('model-visible outputs', () => {
  test('an aggregate answer becomes { ok, row }', () => {
    expect(toModelOutput({ shape: 'aggregate', row: { n: 1 } })).toEqual({ ok: true, row: { n: 1 } });
  });

  test('a groups answer becomes { ok, groups }', () => {
    expect(toModelOutput({ shape: 'groups', groups: [{ r: 'eu' }] })).toEqual({
      ok: true,
      groups: [{ r: 'eu' }],
    });
  });

  test('present exposes only the row count, never the rows', () => {
    const reference = { kind: 'local', rowCount: 2, columns: [], rows: [{ email: 'a@b.c' }] };
    expect(toPresentOutput(reference)).toEqual({ ok: true, rowCount: 2 });
  });

  test('describe keeps only names and types', () => {
    const schema = { columns: [{ name: 'n', type: 'BIGINT', sample: 'x' }] };
    expect(toDescribeOutput(schema)).toEqual({ ok: true, columns: [{ name: 'n', type: 'BIGINT' }] });
  });

  test.each<[string, string]>([
    ["Conversion Error: Could not convert string 'alice@example.com' to INT32", 'type-error'],
    ['invalid input syntax for type integer: "alice@x.com"', 'type-error'],
    ['ERROR: value "4111111111111111" is out of range for type integer', 'type-error'],
    ['Malformed JSON at byte 3 of input: {"email":"alice@x.com"}', 'engine-error'],
    ['Parser Error: syntax error at or near "FORM"', 'syntax-error'],
    ['Binder Error: Referenced column "emial" not found in FROM clause', 'unknown-reference'],
    ['canceling statement due to statement timeout', 'timeout'],
    ['permission denied for table salaries', 'permission-denied'],
  ])('an engine error never reaches the model as free text: %s', (message, code) => {
    const output = toModelError(new Error(message));
    expect(output).toEqual({
      ok: false,
      error: `[${code}] ${ENGINE_ERROR_SENTENCES[code as EngineErrorCode]}`,
    });
    expect(JSON.stringify(output)).not.toContain('alice@x.com');
    expect(JSON.stringify(output)).not.toContain('4111111111111111');
  });

  test('non-Error throwables are classified, never echoed', () => {
    expect(toModelError('boom "alice@x.com"')).toEqual({
      ok: false,
      error: `[engine-error] ${ENGINE_ERROR_SENTENCES['engine-error']}`,
    });
  });

  test('a model-safe error keeps its code and its own text, with literals still redacted', () => {
    expect(toModelError(new ModelSafeError('template', "Unknown column `x` near 'bob@x.io'"))).toEqual({
      ok: false,
      error: "[template] Unknown column `x` near '…'",
    });
  });

  test('redactLiterals keeps double-quoted identifiers', () => {
    expect(redactLiterals('Referenced column "emial" not found')).toBe('Referenced column "emial" not found');
  });
});

describe('turnResultShape', () => {
  const catalog = [
    { datasourceId: 'd', table: 'users', column: 'email', type: 'VARCHAR' },
    { datasourceId: 'd', table: 'users', column: 'region', type: 'VARCHAR' },
    { datasourceId: 'other', table: 'cards', column: 'iban', type: 'VARCHAR' },
  ];

  test('empty classifications still mark detected personal data of attached datasources', () => {
    const ctx = { visibility: grouped(), classifications: [], datasourceIds: ['d'] };
    expect(turnResultShape(ctx, catalog)).toEqual({
      shape: 'groups',
      maxGroups: 20,
      minGroupSize: 5,
      sensitiveColumns: ['users.email'],
    });
  });

  test('a non-sensitive classification cannot clear a detected column', () => {
    const ctx = {
      visibility: grouped(),
      classifications: [
        { datasourceId: 'd', table: 'users', column: 'email', sensitive: false, reason: 'user' as const },
        { datasourceId: 'd', table: 'users', column: 'region', sensitive: true, reason: 'masking' as const },
      ],
      datasourceIds: ['d'],
    };
    expect(turnResultShape(ctx, catalog)).toEqual({
      shape: 'groups',
      maxGroups: 20,
      minGroupSize: 5,
      sensitiveColumns: ['users.region', 'users.email'],
    });
  });

  test('level A stays an aggregate and still carries the detected columns', () => {
    expect(
      turnResultShape({ visibility: strict(), classifications: [], datasourceIds: ['d'] }, catalog),
    ).toEqual({
      shape: 'aggregate',
      sensitiveColumns: ['users.email'],
    });
  });
});

describe('minGroupSize', () => {
  test('the largest minimum group size wins across scopes', () => {
    expect(effectiveVisibility(grouped(20, 3), grouped(20, 10), grouped(20, 2)).minGroupSize).toBe(10);
  });

  test.each<[number | undefined, number]>([
    [undefined, 5],
    [Number.NaN, 5],
    [1, 2],
    [2.2, 3],
    [500, 100],
  ])('clampMinGroupSize(%p) = %p', (input, expected) => {
    expect(clampMinGroupSize(input)).toBe(expected);
  });

  test('level B shapes carry the minimum group size', () => {
    expect(toAgentResultShape(grouped(20, 8), [])).toEqual({
      shape: 'groups',
      maxGroups: 20,
      minGroupSize: 8,
      sensitiveColumns: [],
    });
  });
});
