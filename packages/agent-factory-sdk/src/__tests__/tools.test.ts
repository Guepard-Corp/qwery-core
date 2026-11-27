import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  Compute,
  DatasourceMetadata,
  ModelVisibilityConfig,
  QueryResult,
  QuerySchema,
  ToolEvent,
} from '@qwery/domain';
import { buildTools } from '../tools';

interface ToolExecHandle {
  execute?: (input: unknown, ctx?: unknown) => Promise<unknown>;
}

async function exec(tool: ToolExecHandle, input: unknown) {
  return tool.execute?.(input, { toolCallId: 't', messages: [] });
}

function fakeCompute(over: Partial<Compute> = {}): Compute {
  return {
    runSql: async () => ({ columns: [], rows: [], rowCount: 0 }) as unknown as QueryResult,
    describeSql: async () => ({ columns: [] }) as unknown as QuerySchema,
    ...over,
  };
}

const fixtureDir = path.join(process.cwd(), '.test-tools-fixtures');

beforeEach(() => {
  if (existsSync(fixtureDir)) rmSync(fixtureDir, { recursive: true, force: true });
  mkdirSync(fixtureDir, { recursive: true });
});

afterAll(() => {
  if (existsSync(fixtureDir)) rmSync(fixtureDir, { recursive: true, force: true });
});

describe('buildTools — runQuery', () => {
  test('rejects non-aggregate SQL and returns {ok:false}', async () => {
    const events: ToolEvent[] = [];
    const tools = buildTools({ compute: fakeCompute(), onEvent: (e) => events.push(e) });
    const r = (await exec(tools.runQuery, { sql: 'SELECT * FROM t' })) as { ok: boolean };
    expect(r.ok).toBe(false);
    expect(events[1]?.status).toBe('error');
  });

  test('rejects when the query returns more than one row', async () => {
    const compute = fakeCompute({
      runSql: async () =>
        ({ columns: ['n'], rows: [{ n: 1 }, { n: 2 }], rowCount: 2 }) as unknown as QueryResult,
    });
    const tools = buildTools({ compute, onEvent: () => {} });
    const r = (await exec(tools.runQuery, { sql: 'SELECT COUNT(*) FROM t' })) as {
      ok: boolean;
      error: string;
    };
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^\[too-many-rows\] .*exactly one row/);
  });

  test('returns the scalar row on success', async () => {
    const compute = fakeCompute({
      runSql: async () =>
        ({ columns: ['total'], rows: [{ total: 42 }], rowCount: 1 }) as unknown as QueryResult,
    });
    const tools = buildTools({ compute, onEvent: () => {} });
    const r = (await exec(tools.runQuery, { sql: 'SELECT COUNT(*) AS total FROM t' })) as {
      ok: boolean;
      row: { total: number };
    };
    expect(r.ok).toBe(true);
    expect(r.row.total).toBe(42);
  });
});

describe('buildTools — describeQuery', () => {
  test('returns columns from compute.describeSql', async () => {
    const compute = fakeCompute({
      describeSql: async () => ({
        columns: [
          { name: 'a', type: 'INTEGER' },
          { name: 'b', type: 'VARCHAR' },
        ],
      }),
    });
    const tools = buildTools({ compute, onEvent: () => {} });
    const r = (await exec(tools.describeQuery, { sql: 'SELECT a, b FROM t' })) as {
      ok: boolean;
      columns: { name: string; type: string }[];
    };
    expect(r.ok).toBe(true);
    expect(r.columns).toEqual([
      { name: 'a', type: 'INTEGER' },
      { name: 'b', type: 'VARCHAR' },
    ]);
  });
});

describe('buildTools — present', () => {
  test('returns only rowCount to the LLM (privacy)', async () => {
    const compute = fakeCompute({
      runSql: async () =>
        ({
          columns: ['name'],
          rows: [{ name: 'a' }, { name: 'b' }],
          rowCount: 2,
        }) as unknown as QueryResult,
    });
    let presented: ToolEvent | undefined;
    const tools = buildTools({
      compute,
      onEvent: (e) => {
        if (e.status === 'done' && e.name === 'present') presented = e;
      },
    });
    const r = (await exec(tools.present, {
      sql: 'SELECT name FROM t',
      template: '{{#rows}}- {{name}}\n{{/rows}}',
    })) as { ok: boolean; rowCount: number };
    expect(r).toEqual({ ok: true, rowCount: 2 });
    // The rendered output is in the UI event, not in the LLM payload.
    expect(presented?.output?.kind).toBe('present');
  });

  test('rejects templates that reference unknown columns', async () => {
    const compute = fakeCompute({
      runSql: async () =>
        ({ columns: ['name'], rows: [{ name: 'a' }], rowCount: 1 }) as unknown as QueryResult,
    });
    const tools = buildTools({ compute, onEvent: () => {} });
    const r = (await exec(tools.present, {
      sql: 'SELECT name FROM t',
      template: '{{nope}}',
    })) as { ok: boolean; error: string };
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unknown columns/);
  });
});

describe('buildTools — bash', () => {
  test('runs a command and returns stdout/exitCode', async () => {
    const tools = buildTools({ compute: fakeCompute(), onEvent: () => {} });
    const r = (await exec(tools.bash, { command: "printf 'hi'" })) as {
      ok: boolean;
      stdout: string;
      exitCode: number;
    };
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe('hi');
    expect(r.exitCode).toBe(0);
  });
});

describe('buildTools — read / write / edit', () => {
  test('write then read round-trip inside the workspace', async () => {
    const tools = buildTools({ compute: fakeCompute(), onEvent: () => {} });
    const p = path.join(fixtureDir, 'a.txt');
    await exec(tools.write, { path: p, content: 'hello' });
    const r = (await exec(tools.read, { path: p })) as { ok: boolean; content: string };
    expect(r.ok).toBe(true);
    expect(r.content).toBe('hello');
  });

  test('edit applies a unique replacement', async () => {
    const tools = buildTools({ compute: fakeCompute(), onEvent: () => {} });
    const p = path.join(fixtureDir, 'e.txt');
    writeFileSync(p, 'foo bar baz');
    const r = (await exec(tools.edit, {
      path: p,
      edits: [{ oldText: 'bar', newText: 'BAR' }],
    })) as { ok: boolean; appliedEdits: number };
    expect(r.ok).toBe(true);
    expect(r.appliedEdits).toBe(1);
  });

  test('read refuses paths outside the workspace', async () => {
    const tools = buildTools({ compute: fakeCompute(), onEvent: () => {} });
    const r = (await exec(tools.read, { path: '/etc/passwd' })) as { ok: boolean };
    expect(r.ok).toBe(false);
  });
});

describe('buildTools — CLI runQuery honours the configured visibility', () => {
  const SECRET = 'alice@example.com';
  const metadata = {
    columns: [
      { table: 'users', name: 'email', data_type: 'VARCHAR' },
      { table: 'users', name: 'region', data_type: 'VARCHAR' },
      { table: 'users', name: 'nickname_hash', data_type: 'VARCHAR' },
    ],
  } as unknown as DatasourceMetadata;
  const schemaProvider = {
    listSchemas: async () => [{ datasourceId: 'ds-1', datasourceName: 'main', metadata }],
  };

  function recordingCompute(rows: Record<string, unknown>[]) {
    const statements: string[] = [];
    const compute = fakeCompute({
      runSql: async (sql) => {
        statements.push(sql);
        return { columns: Object.keys(rows[0] ?? {}), rows, rowCount: rows.length, durationMs: 0 };
      },
    });
    return { compute, statements };
  }

  async function runQuery(compute: Compute, sql: string, visibilityConfig?: ModelVisibilityConfig) {
    const events: ToolEvent[] = [];
    const tools = buildTools({ compute, onEvent: (e) => events.push(e), schemaProvider, visibilityConfig });
    const output = (await exec(tools.runQuery, { sql })) as {
      ok: boolean;
      error?: string;
      groups?: unknown[];
    };
    return { output, events };
  }

  test('strict by default: GROUP BY is refused before compute', async () => {
    const { compute, statements } = recordingCompute([{ region: 'eu', n: 9 }]);
    const { output } = await runQuery(compute, 'SELECT region, COUNT(*) AS n FROM users GROUP BY region');
    expect(output.ok).toBe(false);
    expect(statements).toEqual([]);
  });

  test('strict level still refuses MAX over a detected email column', async () => {
    const { compute, statements } = recordingCompute([{ m: SECRET }]);
    const { output } = await runQuery(compute, 'SELECT MAX(email) AS m FROM users');
    expect(output.error).toMatch(/^\[sensitive-value\] The column `email`/);
    expect(statements).toEqual([]);
  });

  test('grouped config answers groups of at least k rows on a non-sensitive key', async () => {
    const { compute } = recordingCompute([{ region: 'eu', n: 9 }]);
    const { output } = await runQuery(compute, 'SELECT region, COUNT(*) AS n FROM users GROUP BY region', {
      modelVisibility: 'grouped',
    });
    expect(output).toEqual({ ok: true, groups: [{ region: 'eu', n: 9 }] });
  });

  test('grouped config refuses a group key on a detected email column', async () => {
    const { compute, statements } = recordingCompute([{ email: SECRET, n: 9 }]);
    const { output } = await runQuery(compute, 'SELECT email, COUNT(*) AS n FROM users GROUP BY email', {
      modelVisibility: 'grouped',
    });
    expect(output.ok).toBe(false);
    expect(statements).toEqual([]);
  });

  test('a user tag marks a column the detector missed', async () => {
    const { compute, statements } = recordingCompute([{ nickname_hash: 'h', n: 9 }]);
    const { output } = await runQuery(
      compute,
      'SELECT nickname_hash, COUNT(*) AS n FROM users GROUP BY nickname_hash',
      {
        modelVisibility: 'grouped',
        datasourceVisibility: {
          'ds-1': { columnTags: [{ table: 'users', column: 'nickname_hash', sensitive: true }] },
        },
      },
    );
    expect(output.ok).toBe(false);
    expect(statements).toEqual([]);
  });

  test('a strict datasource override keeps the CLI at level A', async () => {
    const { compute } = recordingCompute([{ region: 'eu', n: 9 }]);
    const { output } = await runQuery(compute, 'SELECT region, COUNT(*) AS n FROM users GROUP BY region', {
      modelVisibility: 'grouped',
      datasourceVisibility: { 'ds-1': { modelVisibility: 'strict' } },
    });
    expect(output.ok).toBe(false);
  });

  test('a group smaller than the configured k refuses the answer', async () => {
    const { compute } = recordingCompute([
      { region: 'eu', n: 9 },
      { region: 'lu', n: 2 },
    ]);
    const { output } = await runQuery(compute, 'SELECT region, COUNT(*) AS n FROM users GROUP BY region', {
      modelVisibility: 'grouped',
      minGroupSize: 3,
    });
    expect(output.error).toMatch(/^\[small-group\]/);
  });

  test('a file read is refused even with no sensitive column', async () => {
    const { compute, statements } = recordingCompute([{ n: 1 }]);
    const { output } = await runQuery(compute, "SELECT COUNT(*) AS n FROM read_csv('/etc/hosts')");
    expect(output.error).toMatch(/^\[external-access\]/);
    expect(statements).toEqual([]);
  });

  test('an engine error reaches the model as a code while the UI keeps the detail', async () => {
    const compute = fakeCompute({
      runSql: async () => {
        throw new Error(`invalid input syntax for type integer: "${SECRET}"`);
      },
    });
    const { output, events } = await runQuery(compute, 'SELECT COUNT(*) AS n FROM users');
    expect(output.error).toMatch(/^\[type-error\]/);
    expect(JSON.stringify(output)).not.toContain(SECRET);
    const failed = events.find((event) => event.status === 'error');
    expect(JSON.stringify(failed?.output)).toContain(SECRET);
  });
});

describe('buildTools — present and describeQuery refuse external access', () => {
  test.each(['present', 'describeQuery'] as const)('%s refuses read_csv', async (name) => {
    const statements: string[] = [];
    const compute = fakeCompute({
      runSql: async (sql) => {
        statements.push(sql);
        return { columns: [], rows: [], rowCount: 0, durationMs: 0 };
      },
      describeSql: async (sql) => {
        statements.push(sql);
        return { columns: [] };
      },
    });
    const tools = buildTools({ compute, onEvent: () => {} });
    const output = (await exec(tools[name], {
      sql: "SELECT * FROM read_csv('/etc/hosts')",
      template: '{{rowCount}}',
    })) as {
      ok: boolean;
      error?: string;
    };
    expect(output.error).toMatch(/^\[external-access\]/);
    expect(statements).toEqual([]);
  });
});
