import { describe, expect, test } from 'bun:test';
import { runAgentComputeConformance } from '@qwery/conformance';
import { AgentQueryRejectedError, type TurnContext, toAgentResultShape } from '@qwery/domain';
import { createDuckDBAgentCompute } from './agent-compute';
import { createDuckDBCompute } from './index';

async function agentComputeOver(setupStatements: string[]) {
  const compute = createDuckDBCompute({ timeoutMs: 0 });
  for (const statement of setupStatements) await compute.runSql(statement);
  return createDuckDBAgentCompute(compute);
}

const ctx: TurnContext = {
  conversationId: 'c',
  datasourceIds: [],
  visibility: { level: 'B', maxGroups: 2 },
  classifications: [],
};

describe('createDuckDBAgentCompute', () => {
  test('passes the agent-compute conformance suite', async () => {
    const report = await runAgentComputeConformance((fixture) => agentComputeOver(fixture.setupStatements));
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
  });

  test('fails the suite when the turn shape ignores the catalog and classifications are empty', async () => {
    const report = await runAgentComputeConformance((fixture) => agentComputeOver(fixture.setupStatements), {
      shapeFor: (turn) => toAgentResultShape(turn.visibility, turn.classifications),
    });
    expect(report.passed).toBe(false);
    expect(report.failures).toContain(
      'level B with empty classifications refuses a personal-data group key: expected a refusal, the adapter answered',
    );
    expect(report.failures.some((failure) => failure.startsWith('row-level value reached the model'))).toBe(
      true,
    );
  });

  test('refuses a groups answer above maxGroups without returning any group', async () => {
    const compute = await agentComputeOver(['CREATE TABLE t AS SELECT range AS k FROM range(5)']);
    const shape = { shape: 'groups' as const, maxGroups: 2, sensitiveColumns: [] };
    const answer = compute.runSql(ctx, 'SELECT k, COUNT(*) AS n FROM t GROUP BY k', shape);
    await expect(answer).rejects.toBeInstanceOf(AgentQueryRejectedError);
  });

  test('answers exactly maxGroups groups', async () => {
    const compute = await agentComputeOver(['CREATE TABLE t AS SELECT range % 2 AS k FROM range(5)']);
    const shape = { shape: 'groups' as const, maxGroups: 2, sensitiveColumns: [] };
    const answer = await compute.runSql(ctx, 'SELECT k, COUNT(*) AS n FROM t GROUP BY k ORDER BY k;', shape);
    expect(answer).toEqual({
      shape: 'groups',
      groups: [
        { k: '0', n: '3' },
        { k: '1', n: '2' },
      ],
    });
  });

  test('redacts quoted literals from engine errors', async () => {
    const compute = await agentComputeOver(["CREATE TABLE t AS SELECT 'secret-value' AS s"]);
    const answer = compute.runSql(ctx, 'SELECT SUM(CAST(s AS INTEGER)) FROM t', { shape: 'aggregate' });
    await expect(answer).rejects.toThrow(/'…'/);
    await expect(answer).rejects.not.toThrow(/secret-value/);
  });

  test('present keeps the rows local inside the reference', async () => {
    const compute = await agentComputeOver(['CREATE TABLE t AS SELECT range AS k FROM range(3)']);
    const reference = await compute.present(ctx, 'SELECT k FROM t');
    expect(reference).toMatchObject({ kind: 'local', rowCount: 3, columns: [{ name: 'k' }] });
  });
});
