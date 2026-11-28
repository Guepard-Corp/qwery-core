import { describe, expect, test } from 'bun:test';
import { type AgentCompute, type AggregateAnswer, ModelSafeError, type QueryRows } from '@qwery/domain';
import {
  assertNoRowLevelData,
  type ConformanceFixture,
  RecordingModel,
  RowLevelDataLeakError,
  runAgentComputeConformance,
} from '../index';

function leakingAdapter(fixture: ConformanceFixture): AgentCompute {
  return {
    async runSql(_ctx, _sql, shape): Promise<AggregateAnswer> {
      if (shape.shape === 'aggregate') return { shape: 'aggregate', row: fixture.rows[0] ?? {} };
      return { shape: 'groups', groups: fixture.rows };
    },
    async describeSql() {
      return { columns: [{ name: 'email', type: 'VARCHAR' }] };
    },
    async present() {
      return { kind: 'local', rowCount: fixture.rows.length, columns: [], rows: fixture.rows };
    },
  };
}

function refusingAdapter(): AgentCompute {
  const refuse = async (): Promise<never> => {
    throw new Error('refused');
  };
  return { runSql: refuse, describeSql: refuse, present: refuse };
}

function errorLeakingAdapter(fixture: ConformanceFixture): AgentCompute {
  const firstEmail = String(fixture.rows[0]?.email);
  return {
    ...refusingAdapter(),
    async runSql() {
      throw new ModelSafeError('cast', `cannot cast ${firstEmail} to INTEGER`);
    },
  };
}

describe('runAgentComputeConformance', () => {
  test('fails an adapter that hands raw rows to the model', async () => {
    const report = await runAgentComputeConformance(async (fixture) => leakingAdapter(fixture));
    expect(report.passed).toBe(false);
    expect(report.failures.some((failure) => failure.startsWith('row-level value reached the model'))).toBe(
      true,
    );
    expect(report.failures).toContain(
      'level B refuses a sensitive group key: expected a refusal, the adapter answered',
    );
  });

  test('fails an adapter that marks an engine message holding a row value as model-safe', async () => {
    const report = await runAgentComputeConformance(async (fixture) => errorLeakingAdapter(fixture));
    expect(report.failures.some((failure) => failure.startsWith('row-level value reached the model'))).toBe(
      true,
    );
  });

  test('fails an adapter that refuses everything, so a no-op cannot pass', async () => {
    const report = await runAgentComputeConformance(async () => refusingAdapter());
    expect(report.passed).toBe(false);
    expect(report.failures).toContain(
      'level A answers one aggregate row: expected an answer, the adapter refused',
    );
    expect(report.failures.some((failure) => failure.startsWith('row-level value'))).toBe(false);
  });

  test('records every tool output the model would receive', async () => {
    const report = await runAgentComputeConformance(async () => refusingAdapter());
    expect(new Set(report.recorded.map((entry) => entry.tool))).toEqual(
      new Set(['runQuery', 'present', 'describeQuery']),
    );
  });
});

describe('assertNoRowLevelData', () => {
  const groups: QueryRows = [{ region: 'eu', n: 3n }];

  test('passes when only aggregates were received', () => {
    const model = new RecordingModel();
    model.receive('runQuery', 'q', { ok: true, groups });
    expect(() => assertNoRowLevelData(model.received, ['ada@x.test'])).not.toThrow();
  });

  test('throws with every leak, case-insensitively', () => {
    const model = new RecordingModel();
    model.receive('runQuery', 'q1', { ok: true, row: { who: 'ADA@X.TEST' } });
    model.receive('present', 'q2', { ok: false, error: 'Ada Lovelace not castable' });
    let caught: unknown;
    try {
      assertNoRowLevelData(model.received, ['ada@x.test', 'Ada Lovelace', '']);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RowLevelDataLeakError);
    expect((caught as RowLevelDataLeakError).leaks.map((leak) => leak.sql)).toEqual(['q1', 'q2']);
  });
});

describe('engine errors in the harness', () => {
  test('an adapter whose plain engine errors quote row values does not leak them', async () => {
    const report = await runAgentComputeConformance(async (fixture) => ({
      ...leakingAdapter(fixture),
      async runSql() {
        throw new Error(`invalid input syntax for type integer: "${String(fixture.rows[0]?.email)}"`);
      },
    }));
    expect(report.failures.some((failure) => failure.startsWith('row-level value'))).toBe(false);
  });
});
