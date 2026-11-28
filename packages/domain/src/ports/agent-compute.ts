import type { AgentResultShape, AggregateAnswer, ResultReference, TurnContext } from '../agent-contracts';
import type { QuerySchema } from '../query-result';

// Rows never come back through runSql; they only travel inside a ResultReference (ADR #28).
export interface AgentCompute {
  runSql(ctx: TurnContext, sql: string, shape: AgentResultShape): Promise<AggregateAnswer>;
  describeSql(ctx: TurnContext, sql: string): Promise<QuerySchema>;
  present(ctx: TurnContext, sql: string): Promise<ResultReference>;
}
