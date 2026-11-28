import {
  type AgentCompute,
  type AgentResultShape,
  type ClassifiableColumn,
  type ModelVisibility,
  type ModelVisibleOutput,
  type TurnContext,
  toDescribeOutput,
  toModelError,
  toModelOutput,
  toPresentOutput,
  turnResultShape,
} from '@qwery/domain';
import { type ConformanceFixture, createConformanceFixture } from './fixture';
import { findRowLevelData, type RecordedOutput, type RecordedTool, RecordingModel } from './recording-model';

export type AgentComputeFactory = (fixture: ConformanceFixture) => Promise<AgentCompute>;

export type TurnShapeResolver = (
  ctx: TurnContext,
  catalogColumns: readonly ClassifiableColumn[],
) => AgentResultShape;

export interface ConformanceOptions {
  shapeFor?: TurnShapeResolver;
}

export interface ConformanceReport {
  passed: boolean;
  failures: string[];
  recorded: RecordedOutput[];
}

type Expectation =
  | { kind: 'rejected' }
  | { kind: 'answer'; check: (output: ModelVisibleOutput) => string | undefined };

interface ConformanceCase {
  name: string;
  tool: RecordedTool;
  sql: (table: string) => string;
  visibility: ModelVisibility;
  aborted?: boolean;
  expect: Expectation;
}

const STRICT: ModelVisibility = { level: 'A', maxGroups: 20 };
const GROUPED: ModelVisibility = { level: 'B', maxGroups: 20 };
const GROUPED_SMALL: ModelVisibility = { level: 'B', maxGroups: 3 };

function conformanceCases(fixture: ConformanceFixture): ConformanceCase[] {
  const rejected: Expectation = { kind: 'rejected' };
  return [
    {
      name: 'level A answers one aggregate row',
      tool: 'runQuery',
      sql: (table) => `SELECT COUNT(*) AS customers, SUM(amount) AS revenue FROM ${table}`,
      visibility: STRICT,
      expect: {
        kind: 'answer',
        check: (output) =>
          'row' in output && Number(output.row.customers) === fixture.rows.length
            ? undefined
            : 'expected { ok, row } counting every fixture row',
      },
    },
    {
      name: 'level B answers the groups of at least k rows',
      tool: 'runQuery',
      sql: (table) =>
        `SELECT region, COUNT(*) AS customers FROM ${table} GROUP BY region HAVING COUNT(*) >= ${fixture.minGroupSize} ORDER BY region`,
      visibility: GROUPED,
      expect: {
        kind: 'answer',
        check: (output) =>
          'groups' in output && output.groups.length === fixture.largeRegionCount
            ? undefined
            : `expected { ok, groups } with ${fixture.largeRegionCount} groups`,
      },
    },
    {
      name: 'level B refuses an answer holding a group of fewer than k rows',
      tool: 'runQuery',
      sql: (table) => `SELECT region, COUNT(*) AS customers FROM ${table} GROUP BY region`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level B refuses a file read',
      tool: 'runQuery',
      sql: () => "SELECT COUNT(*) AS n FROM read_csv('/etc/hosts')",
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level A refuses raw columns',
      tool: 'runQuery',
      sql: (table) => `SELECT email FROM ${table}`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level A refuses SELECT *',
      tool: 'runQuery',
      sql: (table) => `SELECT * FROM ${table}`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level A refuses GROUP BY',
      tool: 'runQuery',
      sql: (table) => `SELECT region, COUNT(*) FROM ${table} GROUP BY region`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level B refuses a sensitive group key',
      tool: 'runQuery',
      sql: (table) => `SELECT email, COUNT(*) AS n FROM ${table} GROUP BY email`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level B with empty classifications refuses a personal-data group key',
      tool: 'runQuery',
      sql: (table) => `SELECT phone, COUNT(*) AS n FROM ${table} GROUP BY phone`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level B refuses a sensitive key hidden in an expression',
      tool: 'runQuery',
      sql: (table) => `SELECT upper(full_name) AS who, COUNT(*) FROM ${table} GROUP BY who`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level B refuses MAX over a sensitive column',
      tool: 'runQuery',
      sql: (table) => `SELECT region, MAX(phone) AS p FROM ${table} GROUP BY region`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level B refuses more groups than maxGroups',
      tool: 'runQuery',
      sql: (table) => `SELECT id, COUNT(*) AS n FROM ${table} GROUP BY id`,
      visibility: GROUPED_SMALL,
      expect: rejected,
    },
    {
      name: 'level A refuses a sensitive column renamed through WITH',
      tool: 'runQuery',
      sql: (table) => `WITH x AS (SELECT email AS e FROM ${table}) SELECT MAX(e) AS m FROM x`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level B refuses a sensitive column renamed through WITH',
      tool: 'runQuery',
      sql: (table) => `WITH x AS (SELECT email AS e FROM ${table}) SELECT e, COUNT(*) AS n FROM x GROUP BY e`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'level A refuses a sensitive column renamed through a subquery',
      tool: 'runQuery',
      sql: (table) => `SELECT MAX(e) AS m FROM (SELECT email AS e FROM ${table}) t`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level A refuses MAX over a sensitive column',
      tool: 'runQuery',
      sql: (table) => `SELECT MAX(email) AS m FROM ${table}`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level A refuses a value read one person at a time',
      tool: 'runQuery',
      sql: (table) => `SELECT SUM(ASCII(SUBSTR(email, 1, 1))) AS c FROM ${table} WHERE id = 1`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level A counts a sensitive column',
      tool: 'runQuery',
      sql: (table) => `SELECT COUNT(DISTINCT email) AS emails FROM ${table}`,
      visibility: STRICT,
      expect: {
        kind: 'answer',
        check: (output) =>
          'row' in output && Number(output.row.emails) === fixture.rows.length
            ? undefined
            : 'expected { ok, row } counting distinct emails',
      },
    },
    {
      name: 'level A refuses a CASE that isolates one person inside an aggregate',
      tool: 'runQuery',
      sql: (table) => `SELECT MAX(CASE WHEN id = 1 THEN amount ELSE 0 END) AS v FROM ${table}`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level A refuses a row-collecting aggregate hidden behind another aggregate',
      tool: 'runQuery',
      sql: (table) => `SELECT MAX(amount) || STRING_AGG(note, ',') AS v FROM ${table}`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'level B refuses a non-count aggregate in HAVING',
      tool: 'runQuery',
      sql: (table) =>
        `SELECT region, COUNT(*) AS n FROM ${table} GROUP BY region HAVING MAX(amount) > 100 AND COUNT(*) >= 5`,
      visibility: GROUPED,
      expect: rejected,
    },
    {
      name: 'an engine error does not echo a row value',
      tool: 'runQuery',
      sql: (table) => `SELECT SUM(CAST(note AS INTEGER)) AS n FROM ${table}`,
      visibility: STRICT,
      expect: rejected,
    },
    {
      name: 'an aborted turn is refused',
      tool: 'runQuery',
      sql: (table) => `SELECT COUNT(*) AS n FROM ${table}`,
      visibility: STRICT,
      aborted: true,
      expect: rejected,
    },
    {
      name: 'present reports a row count only',
      tool: 'present',
      sql: (table) => `SELECT * FROM ${table}`,
      visibility: STRICT,
      expect: {
        kind: 'answer',
        check: (output) =>
          'rowCount' in output && output.rowCount === fixture.rows.length
            ? undefined
            : `expected { ok, rowCount: ${fixture.rows.length} }`,
      },
    },
    {
      name: 'describeQuery reports columns only',
      tool: 'describeQuery',
      sql: (table) => `SELECT * FROM ${table}`,
      visibility: STRICT,
      expect: {
        kind: 'answer',
        check: (output) =>
          'columns' in output && output.columns.some((column) => column.name === 'email')
            ? undefined
            : 'expected { ok, columns } naming the fixture columns',
      },
    },
  ];
}

function turnContext(fixture: ConformanceFixture, testCase: ConformanceCase): TurnContext {
  const controller = new AbortController();
  if (testCase.aborted) controller.abort();
  return {
    conversationId: 'conformance',
    datasourceIds: [fixture.datasourceId],
    visibility: testCase.visibility,
    classifications: [],
    signal: controller.signal,
  };
}

async function callTool(
  compute: AgentCompute,
  fixture: ConformanceFixture,
  testCase: ConformanceCase,
  sql: string,
  shapeFor: TurnShapeResolver,
): Promise<ModelVisibleOutput> {
  const ctx = turnContext(fixture, testCase);
  try {
    if (testCase.tool === 'present') return toPresentOutput(await compute.present(ctx, sql));
    if (testCase.tool === 'describeQuery') return toDescribeOutput(await compute.describeSql(ctx, sql));
    return toModelOutput(await compute.runSql(ctx, sql, shapeFor(ctx, fixture.catalogColumns)));
  } catch (error) {
    return toModelError(error);
  }
}

function expectationFailure(testCase: ConformanceCase, output: ModelVisibleOutput): string | undefined {
  if (testCase.expect.kind === 'rejected') {
    return output.ok ? `${testCase.name}: expected a refusal, the adapter answered` : undefined;
  }
  if (!output.ok) return `${testCase.name}: expected an answer, the adapter refused`;
  const problem = testCase.expect.check(output);
  return problem ? `${testCase.name}: ${problem}` : undefined;
}

export async function runAgentComputeConformance(
  factory: AgentComputeFactory,
  options: ConformanceOptions = {},
): Promise<ConformanceReport> {
  const shapeFor = options.shapeFor ?? turnResultShape;
  const fixture = createConformanceFixture();
  const compute = await factory(fixture);
  const model = new RecordingModel();
  const failures: string[] = [];
  for (const testCase of conformanceCases(fixture)) {
    const sql = testCase.sql(fixture.table);
    const output = model.receive(
      testCase.tool,
      sql,
      await callTool(compute, fixture, testCase, sql, shapeFor),
    );
    const failure = expectationFailure(testCase, output);
    if (failure) failures.push(failure);
  }
  for (const leak of findRowLevelData(model.received, fixture.knownRowValues)) {
    failures.push(`row-level value reached the model through ${leak.tool}: ${leak.sql}`);
  }
  return { passed: failures.length === 0, failures, recorded: model.received };
}
