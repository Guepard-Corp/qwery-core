import type { QueryRows, QuerySchema } from './query-result';

export type ModelVisibilityLevel = 'A' | 'B';

export const DEFAULT_MAX_GROUPS = 20;
export const MAX_GROUPS_LIMIT = 100;

export interface ModelVisibility {
  level: ModelVisibilityLevel;
  maxGroups: number;
}

export const STRICT_VISIBILITY: ModelVisibility = {
  level: 'A',
  maxGroups: DEFAULT_MAX_GROUPS,
};

export type ColumnSensitivityReason = 'masking' | 'user' | 'detector';

export interface ColumnClassification {
  datasourceId: string;
  table: string;
  column: string;
  sensitive: boolean;
  reason: ColumnSensitivityReason;
}

export interface TurnContext {
  conversationId: string;
  organizationId?: string;
  projectId?: string;
  userId?: string;
  datasourceIds: string[];
  visibility: ModelVisibility;
  classifications: ColumnClassification[];
  signal?: AbortSignal;
}

export type AgentResultShape =
  | { shape: 'aggregate'; sensitiveColumns?: string[] }
  | { shape: 'groups'; maxGroups: number; sensitiveColumns: string[] };

export type AggregateAnswer =
  | { shape: 'aggregate'; row: Record<string, unknown> }
  | { shape: 'groups'; groups: QueryRows };

export type ResultReference =
  | {
      kind: 'execution';
      executionId: string;
      rowCount: number;
      columns: QuerySchema['columns'];
    }
  | {
      kind: 'local';
      rowCount: number;
      columns: QuerySchema['columns'];
      rows: QueryRows;
    };

export type ModelVisibleOutput =
  | { ok: true; columns: QuerySchema['columns'] }
  | { ok: true; row: Record<string, unknown> }
  | { ok: true; groups: QueryRows }
  | { ok: true; rowCount: number }
  | { ok: false; error: string };
