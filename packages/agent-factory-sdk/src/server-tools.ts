import {
  type AgentCompute,
  AgentQueryRejectedError,
  type AgentResultShape,
  type ClassifiableColumn,
  clampMaxGroups,
  type Logger,
  type ModelVisibleOutput,
  type OntologyProvider,
  type ResultReference,
  type SchemaRetriever,
  type TurnContext,
  toDescribeOutput,
  toModelError,
  toModelOutput,
  toPresentOutput,
  turnResultShape,
  validateAgentAnswer,
  validateAgentQuery,
} from '@qwery/domain';
import { type JSONValue, type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { createExpandSchemaTool } from './tools/expand-schema';
import { createSchemaTool, type DatasourceSchemaInfo, type DatasourceSchemaProvider } from './tools/schema';
import { createSearchSchemaTool } from './tools/search-schema';
import { createTracker } from './tools/track';
import { createValidateQueryTool } from './tools/validate-query';

export const SERVER_TOOL_NAMES = [
  'schema',
  'searchSchema',
  'expandSchema',
  'validateQuery',
  'runQuery',
  'describeQuery',
  'present',
] as const;

export type ServerToolName = (typeof SERVER_TOOL_NAMES)[number];

export interface TurnCatalog {
  schemaProvider?: DatasourceSchemaProvider;
  schemaRetriever?: SchemaRetriever;
  ontologyProvider?: OntologyProvider;
}

export interface ServerToolsOptions {
  ctx: TurnContext;
  agentCompute: AgentCompute;
  catalog: TurnCatalog;
  logger: Logger;
}

export type PresentOutput = (ResultReference & { template?: string }) | { ok: false; error: string };

type Failure = { ok: false; error: string };

function failure(err: unknown): Failure {
  const output = toModelError(err);
  return output.ok ? { ok: false, error: '[engine-error] The query failed in the engine.' } : output;
}

function errorCodeOf(failed: Failure): string {
  return failed.error.match(/^\[([^\]]+)\]/)?.[1] ?? 'engine-error';
}

export function resultShapeFor(
  ctx: TurnShapeContext,
  catalogColumns: readonly ClassifiableColumn[] = [],
): AgentResultShape {
  return turnResultShape(ctx, catalogColumns);
}

function catalogColumnsOf(info: DatasourceSchemaInfo): ClassifiableColumn[] {
  return (info.metadata?.columns ?? []).map((column) => ({
    datasourceId: info.datasourceId,
    table: column.table,
    column: column.name,
    type: column.data_type,
  }));
}

async function attachedCatalogColumns(
  ctx: TurnShapeContext,
  schemaProvider: DatasourceSchemaProvider | undefined,
): Promise<ClassifiableColumn[] | undefined> {
  if (!schemaProvider) return undefined;
  const infos = await schemaProvider.listSchemas().catch(() => undefined);
  if (!infos) return undefined;
  const columns: ClassifiableColumn[] = [];
  for (const datasourceId of ctx.datasourceIds) {
    const info = infos.find((candidate) => candidate.datasourceId === datasourceId);
    if (!info?.metadata || info.error) return undefined;
    columns.push(...catalogColumnsOf(info));
  }
  return columns;
}

export type TurnShapeContext = Pick<TurnContext, 'visibility' | 'classifications' | 'datasourceIds'>;

function strictTurnOf(ctx: TurnShapeContext): TurnShapeContext {
  return { ...ctx, visibility: { ...ctx.visibility, level: 'A' } };
}

export async function resolveResultShape(
  ctx: TurnShapeContext,
  schemaProvider: DatasourceSchemaProvider | undefined,
): Promise<AgentResultShape> {
  const columns = await attachedCatalogColumns(ctx, schemaProvider);
  if (!columns) return resultShapeFor(strictTurnOf(ctx));
  return resultShapeFor(ctx, columns);
}

export function modelOutputForPresent(output: PresentOutput): ModelVisibleOutput {
  if ('ok' in output) return output;
  return toPresentOutput(output);
}

export function buildServerTools({ ctx, agentCompute, catalog, logger }: ServerToolsOptions): ToolSet {
  const track = createTracker((event) => {
    logger.debug(`tool.${event.status}`, {
      id: event.id,
      name: event.name,
      conversationId: ctx.conversationId,
    });
  });
  let turnShape: Promise<AgentResultShape> | undefined;
  const shapeOfTurn = () => {
    turnShape ??= resolveResultShape(ctx, catalog.schemaProvider);
    return turnShape;
  };

  return {
    schema: createSchemaTool({ track, schemaProvider: catalog.schemaProvider }),

    searchSchema: createSearchSchemaTool({
      track,
      schemaProvider: catalog.schemaProvider,
      schemaRetriever: catalog.schemaRetriever,
      ontologyProvider: catalog.ontologyProvider,
    }),

    expandSchema: createExpandSchemaTool({ track, schemaProvider: catalog.schemaProvider }),

    validateQuery: createValidateQueryTool({
      track,
      schemaProvider: catalog.schemaProvider,
      ontologyProvider: catalog.ontologyProvider,
    }),

    runQuery: tool({
      description:
        ctx.visibility.level === 'A'
          ? 'Run an AGGREGATE-ONLY query and return the scalar result to the assistant. Every projected column MUST be an aggregate function (COUNT, SUM, AVG, MIN, MAX, MEDIAN, STDDEV, ...). NO column references, NO SELECT *, NO GROUP BY, NO ORDER BY, NO LIMIT. The output must be a single row. For tabular output, use present.'
          : `Run an aggregate query and return its result to the assistant. Either a single row of aggregates, or GROUP BY with at most ${clampMaxGroups(ctx.visibility.maxGroups)} groups where every non-aggregate projection is a group key on a non-sensitive column. For row-level output, use present.`,
      inputSchema: z.object({ sql: z.string().describe('Aggregate SQL.') }),
      execute: async ({ sql }): Promise<ModelVisibleOutput> => {
        try {
          const shape = await shapeOfTurn();
          const check = validateAgentQuery(sql, shape);
          if (!check.ok) throw new AgentQueryRejectedError(check);
          const answer = await agentCompute.runSql(ctx, sql, shape);
          const verdict = validateAgentAnswer(answer, shape, sql);
          if (!verdict.ok) throw new AgentQueryRejectedError(verdict);
          return toModelOutput(answer);
        } catch (err) {
          const failed = failure(err);
          logger.debug('tool.failed', { conversationId: ctx.conversationId, code: errorCodeOf(failed) });
          return failed;
        }
      },
    }),

    describeQuery: tool({
      description:
        'Preview the OUTPUT schema (columns + types) of a query WITHOUT executing it. Use this when you plan to call present and need the column names. Privacy-safe: no row data is exposed.',
      inputSchema: z.object({ sql: z.string() }),
      execute: async ({ sql }): Promise<ModelVisibleOutput> => {
        try {
          const schema = await agentCompute.describeSql(ctx, sql);
          return toDescribeOutput(schema);
        } catch (err) {
          const failed = failure(err);
          logger.debug('tool.failed', { conversationId: ctx.conversationId, code: errorCodeOf(failed) });
          return failed;
        }
      },
    }),

    present: tool({
      description:
        'Execute a SQL query and show its result to the user. You never see the rows; you only learn how many rows the user sees. Optionally pass a Mustache template the user interface may use to render the result. Use this for any non-aggregate / multi-row output.',
      inputSchema: z.object({
        sql: z.string(),
        template: z
          .string()
          .optional()
          .describe('Optional Mustache template using columns from the query result.'),
      }),
      execute: async ({ sql, template }): Promise<PresentOutput> => {
        try {
          const reference = await agentCompute.present(ctx, sql);
          return template === undefined ? reference : { ...reference, template };
        } catch (err) {
          const failed = failure(err);
          logger.debug('tool.failed', { conversationId: ctx.conversationId, code: errorCodeOf(failed) });
          return failed;
        }
      },
      toModelOutput: ({ output }: { output: PresentOutput }) => ({
        type: 'json',
        value: modelOutputForPresent(output) as JSONValue,
      }),
    }),
  };
}
