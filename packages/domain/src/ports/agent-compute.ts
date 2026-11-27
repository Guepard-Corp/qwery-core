import type { AgentResultShape, AggregateAnswer, ResultReference, TurnContext } from '../agent-contracts';
import type { QuerySchema } from '../query-result';

// Rows never come back through runSql: it answers a validated aggregate shape, and rows only travel inside a ResultReference to whatever renders them for the user (ADR #28).
export interface AgentCompute {
  runSql(ctx: TurnContext, sql: string, shape: AgentResultShape): Promise<AggregateAnswer>;
  describeSql(ctx: TurnContext, sql: string): Promise<QuerySchema>;
  present(ctx: TurnContext, sql: string): Promise<ResultReference>;
}
