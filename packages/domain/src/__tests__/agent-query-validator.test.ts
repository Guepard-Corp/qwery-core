import { describe, expect, test } from 'bun:test';
import type { AgentResultShape } from '../agent-contracts';
import {
  AgentQueryRejectedError,
  type AgentQueryRejection,
  type AgentQueryRejectionCode,
  type AgentQueryValidation,
  validateAgentAnswer,
  validateAgentQuery,
  validateExternalAccess,
} from '../agent-query-validator';
import { toModelError } from '../model-visibility';

const aggregate: AgentResultShape = { shape: 'aggregate' };
const groups = (
  sensitiveColumns: string[] = ['email', 'customers.full_name'],
  maxGroups = 20,
): AgentResultShape => ({
  shape: 'groups',
  maxGroups,
  sensitiveColumns,
});

function codeOf(validation: AgentQueryValidation): AgentQueryRejectionCode | 'ok' {
  return validation.ok ? 'ok' : validation.code;
}

describe('validateAgentQuery level A (aggregate)', () => {
  test('accepts the aggregate-only queries accepted today', () => {
    expect(codeOf(validateAgentQuery('SELECT COUNT(*) AS n, SUM(amount) FROM t;', aggregate))).toBe('ok');
  });

  test('rejects GROUP BY exactly like validateAggregateOnly', () => {
    expect(codeOf(validateAgentQuery('SELECT region, COUNT(*) FROM t GROUP BY region', aggregate))).toBe(
      'not-aggregate-only',
    );
  });

  test('rejects a second statement hidden after the aggregate', () => {
    expect(codeOf(validateAgentQuery('SELECT COUNT(*) FROM t; DROP TABLE t', aggregate))).toBe(
      'not-a-single-select',
    );
  });

  test('rejects a window aggregate that would yield one row per raw row', () => {
    expect(codeOf(validateAgentQuery('SELECT SUM(amount) OVER (PARTITION BY id) FROM t', aggregate))).toBe(
      'window-function',
    );
  });

  test('rejects unbalanced parentheses that would escape a wrapping subquery', () => {
    const sql = 'SELECT COUNT(*) FROM t) AS x, (SELECT email FROM t';
    expect(codeOf(validateAgentQuery(sql, aggregate))).toBe('not-a-single-select');
    expect(codeOf(validateAgentQuery(sql, groups()))).toBe('not-a-single-select');
  });

  test.each([
    "SELECT COUNT(*) /* ' */, (SELECT string_agg(email) FROM t) /* ' */ FROM t",
    "SELECT COUNT(*) -- '\n, (SELECT string_agg(email) FROM t) -- '\nFROM t",
    "SELECT COUNT(*), $$'$$, (SELECT string_agg(email) FROM t), '' FROM t",
    "SELECT COUNT(*), E'\\'', (SELECT string_agg(email) FROM t), '' FROM t",
  ])('rejects a lexical trick that hides code from the validator: %s', (sql) => {
    expect(codeOf(validateAgentQuery(sql, aggregate))).toBe('not-a-single-select');
    expect(codeOf(validateAgentQuery(sql, groups()))).toBe('not-a-single-select');
  });

  test('keeps a dash or a slash inside literals and quoted names legal', () => {
    const sql = `SELECT COUNT(*) AS "a--b" FROM t WHERE note = '-- /* $1'`;
    expect(codeOf(validateAgentQuery(sql, aggregate))).toBe('ok');
  });

  test('keeps a parenthesis inside a string literal legal', () => {
    expect(codeOf(validateAgentQuery("SELECT COUNT(*) FROM t WHERE note = ')'", aggregate))).toBe('ok');
  });

  test('keeps a semicolon inside a string literal legal', () => {
    expect(codeOf(validateAgentQuery("SELECT COUNT(*) FROM t WHERE note = 'a;b'", aggregate))).toBe('ok');
  });
});

describe('validateAgentQuery level B (groups) accepts', () => {
  test.each([
    'SELECT region, COUNT(*) AS n FROM customers GROUP BY region',
    'SELECT region AS r, COUNT(*) n FROM customers GROUP BY r ORDER BY n DESC LIMIT 5',
    'SELECT region, COUNT(*) AS n FROM customers GROUP BY 1',
    'SELECT region, plan, AVG(amount), COUNT(*) AS n FROM customers GROUP BY ALL',
    "SELECT date_trunc('month', created_at) AS m, SUM(amount), COUNT(*) AS n FROM t GROUP BY date_trunc('month', created_at)",
    'SELECT COUNT(DISTINCT email) FROM customers',
    'SELECT region, COUNT(*) AS n FROM customers WHERE amount > 10 GROUP BY region HAVING COUNT(*) > 2',
    'SELECT c.region, MAX(amount), COUNT(o.id) AS n FROM customers c JOIN orders o ON o.cid = c.id GROUP BY c.region',
  ])('%s', (sql) => {
    expect(codeOf(validateAgentQuery(sql, groups()))).toBe('ok');
  });
});

describe('validateAgentQuery level B (groups) rejects', () => {
  test.each<[string, AgentQueryRejectionCode]>([
    ['SELECT email, COUNT(*) FROM customers GROUP BY email', 'sensitive-group-key'],
    ['SELECT c.email, COUNT(*) FROM customers c GROUP BY c.email', 'sensitive-group-key'],
    ['SELECT "Email", COUNT(*) FROM customers GROUP BY "Email"', 'sensitive-group-key'],
    ['SELECT lower(email) AS e, COUNT(*) FROM customers GROUP BY e', 'sensitive-group-key'],
    ['SELECT email, COUNT(*) FROM customers GROUP BY 1', 'sensitive-group-key'],
    ['SELECT full_name, COUNT(*) FROM customers GROUP BY ALL', 'sensitive-group-key'],
    ['SELECT region, COUNT(*) FROM customers GROUP BY region, full_name', 'sensitive-group-key'],
    ['SELECT region, MAX(email) FROM customers GROUP BY region', 'sensitive-value-aggregate'],
    ['SELECT region, ARG_MAX(full_name, amount) FROM customers GROUP BY region', 'sensitive-value-aggregate'],
    ['SELECT region, plan, COUNT(*) FROM customers GROUP BY region', 'projection-not-group-key'],
    ['SELECT id, amount FROM customers', 'projection-not-group-key'],
    ['SELECT region, STRING_AGG(plan) FROM customers GROUP BY region', 'unknown-aggregate'],
    ['SELECT * FROM customers', 'select-star'],
    ['SELECT c.*, COUNT(*) FROM customers c GROUP BY ALL', 'select-star'],
    ['SELECT region, COUNT(*) OVER () FROM customers', 'window-function'],
    ['SELECT region, COUNT(*) FROM customers GROUP BY region QUALIFY COUNT(*) > 1', 'window-function'],
    ['SELECT name, COUNT(*) FROM (SELECT email AS name FROM customers) GROUP BY name', 'subquery'],
    ['WITH x AS (SELECT email FROM customers) SELECT COUNT(*) FROM x', 'not-a-single-select'],
    ['SELECT region, COUNT(*) FROM a GROUP BY region UNION SELECT email, 1 FROM b', 'set-operation'],
    ['SELECT region, COUNT(*) FROM customers GROUP BY 3', 'invalid-group-key'],
    ['DELETE FROM customers', 'not-a-single-select'],
  ])('%s -> %s', (sql, code) => {
    expect(codeOf(validateAgentQuery(sql, groups()))).toBe(code);
  });

  test.each([0, 101, 2.5, Number.NaN])('maxGroups %p is invalid', (maxGroups) => {
    expect(codeOf(validateAgentQuery('SELECT COUNT(*) FROM t', groups([], maxGroups)))).toBe(
      'invalid-max-groups',
    );
  });

  test('reasons name columns, never data values', () => {
    const verdict = validateAgentQuery(
      "SELECT email, COUNT(*) FROM c WHERE email = 'bob@x.io' GROUP BY email",
      groups(),
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.ok ? '' : verdict.reason).not.toContain('bob@x.io');
  });
});

describe('validateAgentAnswer', () => {
  test('accepts one scalar aggregate row', () => {
    expect(
      codeOf(validateAgentAnswer({ shape: 'aggregate', row: { n: 3n, at: new Date(0) } }, aggregate)),
    ).toBe('ok');
  });

  test('accepts exactly maxGroups groups', () => {
    const answer = {
      shape: 'groups' as const,
      groups: [
        { r: 'eu', n: 5 },
        { r: 'us', n: 9n },
      ],
    };
    const sql = 'SELECT r, COUNT(*) AS n FROM t GROUP BY r';
    expect(codeOf(validateAgentAnswer(answer, groups([], 2), sql))).toBe('ok');
  });

  test('refuses more than maxGroups groups', () => {
    const answer = { shape: 'groups' as const, groups: [{ n: 1 }, { n: 2 }, { n: 3 }] };
    expect(codeOf(validateAgentAnswer(answer, groups([], 2)))).toBe('too-many-rows');
  });

  test('refuses a list value that could carry rows', () => {
    expect(codeOf(validateAgentAnswer({ shape: 'aggregate', row: { all: ['a', 'b'] } }, aggregate))).toBe(
      'non-scalar-value',
    );
  });

  test('refuses an answer whose shape differs from the requested one', () => {
    expect(codeOf(validateAgentAnswer({ shape: 'groups', groups: [] }, aggregate))).toBe('shape-mismatch');
  });

  test('refuses an invalid maxGroups even with few groups', () => {
    expect(codeOf(validateAgentAnswer({ shape: 'groups', groups: [] }, groups([], 500)))).toBe(
      'invalid-max-groups',
    );
  });
});

describe('AgentQueryRejectedError', () => {
  test('carries the rejection code and reason', () => {
    const error = new AgentQueryRejectedError({ ok: false, code: 'too-many-rows', reason: 'too many' });
    expect(error.code).toBe('too-many-rows');
    expect(error.message).toBe('too many');
  });
});

describe('validateAgentQuery refuses whole-row references', () => {
  test.each<[string, AgentResultShape]>([
    ['SELECT to_json(c), COUNT(*) FROM customers c GROUP BY ALL', groups()],
    ['SELECT customers, COUNT(*) FROM customers GROUP BY customers', groups()],
    ['SELECT region, MAX(c) FROM customers AS c GROUP BY region', groups()],
    ['SELECT MAX(o) FROM customers c JOIN orders o ON o.cid = c.id', aggregate],
  ])('%s', (sql, shape) => {
    expect(codeOf(validateAgentQuery(sql, shape))).toBe('row-reference');
  });

  test.each<[string, AgentResultShape]>([
    ["SELECT COLUMNS('.*mail'), COUNT(*) FROM customers GROUP BY ALL", groups()],
    ['SELECT region, struct_pack(*) FROM customers GROUP BY ALL', groups()],
  ])('%s is a star expansion', (sql, shape) => {
    expect(codeOf(validateAgentQuery(sql, shape))).toBe('select-star');
  });

  test('a column qualified by the table alias stays legal', () => {
    expect(
      codeOf(
        validateAgentQuery('SELECT c.region, COUNT(c.id) AS n FROM customers c GROUP BY c.region', groups()),
      ),
    ).toBe('ok');
  });

  test('counting a whole row through its alias is a row reference', () => {
    expect(
      codeOf(
        validateAgentQuery('SELECT c.region, COUNT(c) AS n FROM customers c GROUP BY c.region', groups()),
      ),
    ).toBe('row-reference');
  });
});

describe('refusal reasons survive the model-error redaction', () => {
  function modelErrorOf(validation: AgentQueryValidation): string {
    if (validation.ok) throw new Error('expected a refusal');
    const output = toModelError(new AgentQueryRejectedError(validation));
    return output.ok ? '' : output.error;
  }

  test('a sensitive group key is named, its row-value literal is redacted', () => {
    const sql = "SELECT email, COUNT(*) FROM c WHERE email = 'bob@x.io' GROUP BY email";
    const verdict = validateAgentQuery(sql, groups());
    expect(verdict).toMatchObject({ ok: false, code: 'sensitive-group-key', column: 'email' });
    expect(modelErrorOf(verdict)).toBe(
      '[sensitive-group-key] The column `email` is sensitive and cannot be a group key.',
    );
  });

  test('a value-revealing aggregate names the sensitive column', () => {
    const verdict = validateAgentQuery('SELECT region, MAX(full_name) FROM c GROUP BY region', groups());
    expect(verdict).toMatchObject({ code: 'sensitive-value-aggregate', column: 'full_name' });
    expect(modelErrorOf(verdict)).toContain('`full_name`');
  });

  test('a level-A refusal names the projection but redacts the literal inside it', () => {
    const verdict = validateAgentQuery("SELECT COALESCE(email, 'bob@x.io') FROM c", aggregate);
    const message = modelErrorOf(verdict);
    expect(message).toContain('`COALESCE`');
    expect(message).not.toContain('bob@x.io');
  });

  test('a level-A bare column is named', () => {
    const message = modelErrorOf(validateAgentQuery('SELECT email FROM c', aggregate));
    expect(message).toContain('`email`');
  });

  test('refusals without a column carry no column field', () => {
    expect(validateAgentQuery('SELECT * FROM c', groups())).not.toHaveProperty('column');
  });
});

describe('validateAgentQuery mirrors the engine statement-wide rules', () => {
  const sensitive = ['customer.email', 'first_name', 'last_name', 'phone'];
  const strictGuarded: AgentResultShape = { shape: 'aggregate', sensitiveColumns: sensitive };
  const groupedGuarded: AgentResultShape = { shape: 'groups', maxGroups: 20, sensitiveColumns: sensitive };
  const bothLevels = [
    ['A', strictGuarded],
    ['B', groupedGuarded],
  ] as const;

  describe.each(bothLevels)('level %s', (_level, shape) => {
    test.each<[string, AgentQueryRejectionCode[]]>([
      [
        'with x as (select email e from customer) select max(e) from x',
        ['not-a-single-select', 'not-aggregate-only'],
      ],
      [
        'select max(e) from (select email e from customer) t',
        ['derived-relation', 'subquery', 'row-reference'],
      ],
      ["select count(*) from customer c where to_json(c)::text like '%@%'", ['row-reference']],
      ["select count(*) from customer where to_json(customer)::text like '%@%'", ['row-reference']],
      [
        'select sum(ascii(substr(email, 1, 1))) from customer where id = (select min(id) from customer)',
        ['sensitive-value', 'subquery'],
      ],
      ["select count(*) from customer where email like 'a%'", ['sensitive-value']],
      ["select count(*) filter (where email like 'a%') from customer", ['sensitive-value']],
      ['select count(*) from customer c join orders o on o.email = c.email', ['sensitive-value']],
      ['select count(*) from customer join orders using (email)', ['sensitive-value']],
      ['select count((select max(email) from customer)) from customer', ['sensitive-value', 'subquery']],
      ['select max(email) from customer', ['sensitive-value', 'sensitive-value-aggregate']],
      ['select sum(length(phone)) from customer where id = 42', ['sensitive-value']],
      ["select count(*) from customer u(k, mail) where mail like 'a%'", ['derived-relation']],
      ['select count(*) from generate_series(1, 3) g', ['derived-relation']],
      ["select count(*) from read_csv('/etc/hosts')", ['external-access']],
      ['select count(*) from customer where extract(year from first_name) = 1', ['sensitive-value']],
      ['select count(*) from customer where profile.email is not null', ['sensitive-value']],
    ])('%s', (sql, codes) => {
      expect(codes).toContain(codeOf(validateAgentQuery(sql, shape)));
    });

    test.each([
      'select count(email) from customer',
      'select count(distinct customer.email) from customer',
      'select count(*) from customer where amount > 10',
      'select count(*), avg(amount) from customer c where c.amount > 0',
      'select count(*) from customer where extract(year from created_at) = 2026',
    ])('accepts %s', (sql) => {
      expect(codeOf(validateAgentQuery(sql, shape))).toBe('ok');
    });
  });

  test('level B groups a non-sensitive key and counts a sensitive column', () => {
    const sql =
      'select c.region, count(distinct c.email) as emails, count(*) as n from customer c group by c.region';
    expect(codeOf(validateAgentQuery(sql, groupedGuarded))).toBe('ok');
  });

  test('group by a whole row alias is refused', () => {
    const sql = 'select count(*) from customer c group by c';
    expect(codeOf(validateAgentQuery(sql, groupedGuarded))).toBe('row-reference');
  });

  test('without sensitive columns, table functions stay allowed at level A', () => {
    expect(codeOf(validateAgentQuery('select count(*) from range(10) r', { shape: 'aggregate' }))).toBe('ok');
  });

  test('the sensitive-value refusal names the column so it survives redaction', () => {
    const verdict = validateAgentQuery(
      "select count(*) from customer where email = 'bob@x.io'",
      strictGuarded,
    );
    expect(verdict).toMatchObject({ code: 'sensitive-value', column: 'email' });
    expect(toModelError(new AgentQueryRejectedError(verdict as AgentQueryRejection))).toEqual({
      ok: false,
      error: '[sensitive-value] The column `email` is sensitive: it may only be counted, as COUNT(email).',
    });
  });
});

describe('minimum group size at level B', () => {
  const shapeWithK = (minGroupSize?: number): AgentResultShape => ({
    shape: 'groups',
    maxGroups: 20,
    sensitiveColumns: [],
    ...(minGroupSize === undefined ? {} : { minGroupSize }),
  });
  const grouped = 'SELECT region, COUNT(*) AS n FROM customers GROUP BY region';

  test('a grouped query without an aliased row count is refused', () => {
    expect(
      codeOf(validateAgentQuery('SELECT region, COUNT(*) FROM customers GROUP BY region', shapeWithK())),
    ).toBe('missing-group-count');
  });

  test('count(distinct ...) is not a row count', () => {
    const sql = 'SELECT region, COUNT(DISTINCT plan) AS n FROM customers GROUP BY region';
    expect(codeOf(validateAgentQuery(sql, shapeWithK()))).toBe('missing-group-count');
  });

  test('a single aggregate row needs no group count', () => {
    expect(codeOf(validateAgentQuery('SELECT AVG(amount) FROM customers', shapeWithK()))).toBe('ok');
  });

  test.each<[Record<string, unknown>[], number | undefined, AgentQueryRejectionCode | 'ok']>([
    [
      [
        { region: 'eu', n: 5 },
        { region: 'us', n: 7 },
      ],
      undefined,
      'ok',
    ],
    [
      [
        { region: 'eu', n: 5 },
        { region: 'us', n: 4 },
      ],
      undefined,
      'small-group',
    ],
    [
      [
        { region: 'eu', N: '12' },
        { region: 'us', N: '3' },
      ],
      3,
      'ok',
    ],
    [[{ region: 'eu', n: 2 }], 3, 'small-group'],
    [[{ region: 'eu', n: 2 }], 1, 'ok'],
    [[{ region: 'eu', n: 99 }], 500, 'small-group'],
    [[{ region: 'eu' }], undefined, 'small-group'],
  ])('groups %j with k=%p -> %s', (rows, k, code) => {
    expect(codeOf(validateAgentAnswer({ shape: 'groups', groups: rows }, shapeWithK(k), grouped))).toBe(code);
  });

  test('an answer validated without its SQL fails closed', () => {
    expect(codeOf(validateAgentAnswer({ shape: 'groups', groups: [{ n: 50 }] }, shapeWithK()))).toBe(
      'missing-group-count',
    );
  });

  test('an empty groups answer needs no count', () => {
    expect(codeOf(validateAgentAnswer({ shape: 'groups', groups: [] }, shapeWithK()))).toBe('ok');
  });
});

describe('external access is refused at every level', () => {
  const plain: AgentResultShape = { shape: 'aggregate' };
  const plainGroups: AgentResultShape = { shape: 'groups', maxGroups: 20, sensitiveColumns: [] };

  test.each([
    "select count(*) from read_csv('/etc/hosts')",
    "select count(*) from read_text('/etc/passwd')",
    "select count(*) from '/etc/hosts.csv'",
    "select count(*) from glob('/home/*')",
    "select count(*) from parquet_scan('s3://bucket/x.parquet')",
    "select count(*) from sniff_csv('/tmp/a.csv')",
    "select count(*) from query('select * from secrets')",
    "select count(*) from t where name = getenv('HOME')",
    "select count(*) from httpfs_read('https://example.test')",
    "select count(*) from t where x in (select y from read_json('/tmp/a.json'))",
  ])('%s', (sql) => {
    expect(codeOf(validateAgentQuery(sql, plain))).toBe('external-access');
    const grouped = sql.replace('select count(*)', 'select count(*) as n');
    expect(['external-access', 'subquery']).toContain(codeOf(validateAgentQuery(grouped, plainGroups)));
  });

  test.each([
    "select count(*) from t where trim(both 'x' from name) = 'a'",
    'select count(*) from t where extract(year from created_at) = 2026',
    'select count(*) from range(10) r',
  ])('keeps %s legal', (sql) => {
    expect(codeOf(validateAgentQuery(sql, plain))).toBe('ok');
  });
});

describe('validateExternalAccess', () => {
  test('refuses a file read in a present-style query', () => {
    expect(codeOf(validateExternalAccess("SELECT * FROM read_csv('/etc/hosts')"))).toBe('external-access');
  });

  test('lets row-level present queries through', () => {
    expect(codeOf(validateExternalAccess('SELECT c.*, to_json(c) FROM customers c'))).toBe('ok');
  });
});

describe('aggregate arguments, row-collecting aggregates and clause aggregates', () => {
  const plainA: AgentResultShape = { shape: 'aggregate' };
  const plainB: AgentResultShape = { shape: 'groups', maxGroups: 20, sensitiveColumns: [] };
  const levels = [
    ['A', plainA, ''],
    ['B', plainB, ', count(*) as n'],
  ] as const;

  describe.each(levels)('level %s', (_level, shape, groupCount) => {
    test.each<[string, AgentQueryRejectionCode]>([
      ['select max(case when id = 42 then salary else 0 end) as v{gc} from emp', 'aggregate-argument'],
      ['select sum(salary * (id = 42)::int) as v{gc} from emp', 'aggregate-argument'],
      ['select sum(coalesce(case when id = 42 then salary end, 0)) as v{gc} from emp', 'aggregate-argument'],
      ['select avg(iif(id = 42, salary, 0)) as v{gc} from emp', 'aggregate-argument'],
      ['select sum(nullif(id, 42)) as v{gc} from emp', 'aggregate-argument'],
      ['select max(salary + 0) as v{gc} from emp', 'aggregate-argument'],
      ['select max(length(name)) as v{gc} from emp', 'aggregate-argument'],
      ['select sum(salary) filter (where id = 42) as v{gc} from emp', 'aggregate-argument'],
      ['select count(case when id = 42 then 1 end) as v{gc} from emp', 'aggregate-argument'],
      [
        'select quantile_cont(case when id = 42 then salary end, 0.5) as v{gc} from emp',
        'aggregate-argument',
      ],
      ['select count_if(id = 42 and salary > 100000) as v{gc} from emp', 'row-collecting-aggregate'],
      ['select bool_or(salary > 100000) as v{gc} from emp', 'row-collecting-aggregate'],
      ["select max(amount) || string_agg(name, ',') as v{gc} from emp", 'row-collecting-aggregate'],
      ['select sum(amount) + length(list(name)) as v{gc} from emp', 'row-collecting-aggregate'],
      ['select max_by(name, salary) as v{gc} from emp', 'row-collecting-aggregate'],
      ['select any_value(name) as v{gc} from emp', 'row-collecting-aggregate'],
    ])('%s', (template, code) => {
      const earlierRefusals: AgentQueryRejectionCode[] = ['not-aggregate-only', 'unknown-aggregate'];
      expect([code, ...earlierRefusals]).toContain(
        codeOf(validateAgentQuery(template.replace('{gc}', groupCount), shape)),
      );
      expect(codeOf(validateAgentQuery(template.replace('{gc}', groupCount), shape))).not.toBe('ok');
    });

    test.each([
      'select sum(amount) as v{gc} from emp',
      'select avg(cast(amount as double)) as v{gc} from emp',
      'select avg(amount::decimal(10, 2)) as v{gc} from emp',
      'select quantile_cont(amount, 0.5) as v{gc} from emp',
      'select count(distinct region) as v{gc} from emp',
      'select arg_max(region, amount) as v{gc} from emp',
      'select max(e.amount) as v{gc} from emp e',
    ])('accepts %s', (template) => {
      expect(codeOf(validateAgentQuery(template.replace('{gc}', groupCount), shape))).toBe('ok');
    });
  });

  test.each<[string, AgentQueryRejectionCode]>([
    [
      'select region, count(*) as n from emp group by region having max(case when id = 42 then salary end) > 100000',
      'aggregate-argument',
    ],
    ['select region, count(*) as n from emp group by region having max(salary) > 100000', 'clause-aggregate'],
    [
      'select region, count(*) as n from emp group by region having avg(salary) > 1 order by n',
      'clause-aggregate',
    ],
    ['select region, count(*) as n from emp group by region order by sum(salary) desc', 'clause-aggregate'],
    ['select count(*) as n from emp having sum(salary) > 5', 'clause-aggregate'],
  ])('level B refuses %s', (sql, code) => {
    const shape = sql.includes('group by') ? plainB : plainA;
    expect(codeOf(validateAgentQuery(sql, shape))).toBe(code);
  });

  test.each([
    'select region, count(*) as n from emp group by region having count(*) >= 5 order by n desc',
    'select region, count(*) as n from emp group by region order by count(*) desc limit 3',
    'select region, count(*) as n from emp group by region order by region',
  ])('level B keeps COUNT and plain keys in HAVING and ORDER BY: %s', (sql) => {
    expect(codeOf(validateAgentQuery(sql, plainB))).toBe('ok');
  });
});
