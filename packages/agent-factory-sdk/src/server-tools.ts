import {
  type AgentCompute,
  type AgentResultShape,
  type AggregateAnswer,
  type Logger,
  MAX_GROUPS_LIMIT,
  type ModelVisibleOutput,
  type OntologyProvider,
  type ResultReference,
  type SchemaRetriever,
  type TurnContext,
  validateAggregateOnly,
} from '@qwery/domain';
import { type JSONValue, type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { createExpandSchemaTool } from './tools/expand-schema';
import { createSchemaTool, type DatasourceSchemaProvider } from './tools/schema';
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
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}

export function resultShapeFor(ctx: TurnContext): AgentResultShape {
  if (ctx.visibility.level === 'A') return { shape: 'aggregate' };
  const maxGroups = Math.min(Math.max(1, Math.trunc(ctx.visibility.maxGroups)), MAX_GROUPS_LIMIT);
  const attached = new Set(ctx.datasourceIds);
  const sensitiveColumns = [
    ...new Set(
      ctx.classifications
        .filter((c) => c.sensitive && attached.has(c.datasourceId))
        .map((c) => `${c.table}.${c.column}`),
    ),
  ];
  return { shape: 'groups', maxGroups, sensitiveColumns };
}

export function modelOutputForAnswer(shape: AgentResultShape, answer: AggregateAnswer): ModelVisibleOutput {
  if (answer.shape === 'aggregate') return { ok: true, row: answer.row };
  if (shape.shape !== 'groups') {
    throw new Error('runQuery: grouped results are not allowed at this visibility level. Use present.');
  }
  if (answer.groups.length > shape.maxGroups) {
    throw new Error(`runQuery: more than ${shape.maxGroups} groups. Aggregate further or use present.`);
  }
  return { ok: true, groups: answer.groups };
}

export function modelOutputForPresent(output: PresentOutput): ModelVisibleOutput {
  if ('ok' in output) return output;
  return { ok: true, rowCount: output.rowCount };
}

export function buildServerTools({ ctx, agentCompute, catalog, logger }: ServerToolsOptions): ToolSet {
  const track = createTracker((event) => {
    logger.debug(`tool.${event.status}`, {
      id: event.id,
      name: event.name,
      conversationId: ctx.conversationId,
    });
  });
  const shape = resultShapeFor(ctx);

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
        shape.shape === 'aggregate'
          ? 'Run an AGGREGATE-ONLY query and return the scalar result to the assistant. Every projected column MUST be an aggregate function (COUNT, SUM, AVG, MIN, MAX, MEDIAN, STDDEV, ...). NO column references, NO SELECT *, NO GROUP BY, NO ORDER BY, NO LIMIT. The output must be a single row. For tabular output, use present.'
          : `Run an aggregate query and return its result to the assistant. Either a single row of aggregates, or GROUP BY with at most ${shape.maxGroups} groups where every non-aggregate projection is a group key on a non-sensitive column. For row-level output, use present.`,
      inputSchema: z.object({ sql: z.string().describe('Aggregate SQL.') }),
      execute: async ({ sql }): Promise<ModelVisibleOutput> => {
        try {
          if (shape.shape === 'aggregate') {
            const check = validateAggregateOnly(sql);
            if (!check.ok) throw new Error(check.reason);
          }
          const answer = await agentCompute.runSql(ctx, sql, shape);
          return modelOutputForAnswer(shape, answer);
        } catch (err) {
          return failure(err);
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
          return { ok: true, columns: schema.columns };
        } catch (err) {
          return failure(err);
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
          return failure(err);
        }
      },
      toModelOutput: ({ output }: { output: PresentOutput }) => ({
        type: 'json',
        value: modelOutputForPresent(output) as JSONValue,
      }),
    }),
  };
}
