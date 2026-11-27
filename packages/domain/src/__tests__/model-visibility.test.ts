import { describe, expect, test } from 'bun:test';
import type { ColumnClassification, ModelVisibility } from '../agent-contracts';
import {
  clampMaxGroups,
  effectiveVisibility,
  redactLiterals,
  toAgentResultShape,
  toDescribeOutput,
  toModelError,
  toModelOutput,
  toPresentOutput,
  turnResultShape,
} from '../model-visibility';

const grouped = (maxGroups = 20): ModelVisibility => ({ level: 'B', maxGroups });
const strict = (maxGroups = 20): ModelVisibility => ({ level: 'A', maxGroups });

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

  test('errors lose every quoted literal, which may hold a row value', () => {
    const error = new Error("Conversion Error: Could not convert string 'alice@example.com' to INT32");
    expect(toModelError(error)).toEqual({
      ok: false,
      error: "Conversion Error: Could not convert string '…' to INT32",
    });
  });

  test('non-Error throwables are stringified then redacted', () => {
    expect(toModelError("bad 'it''s'")).toEqual({ ok: false, error: "bad '…'" });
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
