import {
  type AgentCompute,
  AgentQueryRejectedError,
  type AgentResultShape,
  type AggregateAnswer,
  type Compute,
  type QueryRows,
  type QuerySchema,
  type ResultReference,
  redactLiterals,
  type TurnContext,
  validateAgentAnswer,
  validateAgentQuery,
} from '@qwery/domain';

function statementOf(sql: string): string {
  return sql.trim().replace(/;\s*$/, '');
}

function ensureActive(ctx: TurnContext): void {
  if (ctx.signal?.aborted) throw new Error('The turn was cancelled.');
}

async function withRedactedErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AgentQueryRejectedError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactLiterals(message));
  }
}

function rowLimitFor(shape: AgentResultShape): number {
  return shape.shape === 'aggregate' ? 2 : shape.maxGroups + 1;
}

function toAnswer(shape: AgentResultShape, rows: QueryRows): AggregateAnswer {
  if (shape.shape === 'groups') return { shape: 'groups', groups: rows };
  if (rows.length > 1) {
    throw new AgentQueryRejectedError({
      ok: false,
      code: 'too-many-rows',
      reason: 'An aggregate query must return exactly one row.',
    });
  }
  return { shape: 'aggregate', row: rows[0] ?? {} };
}

export function createDuckDBAgentCompute(compute: Compute): AgentCompute {
  return {
    async runSql(ctx: TurnContext, sql: string, shape: AgentResultShape): Promise<AggregateAnswer> {
      ensureActive(ctx);
      const statement = statementOf(sql);
      const query = validateAgentQuery(statement, shape);
      if (!query.ok) throw new AgentQueryRejectedError(query);
      const bounded = `SELECT * FROM (${statement}) AS agent_answer LIMIT ${rowLimitFor(shape)}`;
      const result = await withRedactedErrors(() => compute.runSql(bounded));
      const answer = toAnswer(shape, result.rows);
      const verdict = validateAgentAnswer(answer, shape, statement);
      if (!verdict.ok) throw new AgentQueryRejectedError(verdict);
      return answer;
    },

    async describeSql(ctx: TurnContext, sql: string): Promise<QuerySchema> {
      ensureActive(ctx);
      return withRedactedErrors(() => compute.describeSql(statementOf(sql)));
    },

    async present(ctx: TurnContext, sql: string): Promise<ResultReference> {
      ensureActive(ctx);
      const statement = statementOf(sql);
      const schema = await withRedactedErrors(() => compute.describeSql(statement));
      const result = await withRedactedErrors(() => compute.runSql(statement));
      return { kind: 'local', rowCount: result.rowCount, columns: schema.columns, rows: result.rows };
    },
  };
}
