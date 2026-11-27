export class ModelSafeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ModelSafeError';
    this.code = code;
  }
}

export type EngineErrorCode =
  | 'timeout'
  | 'cancelled'
  | 'permission-denied'
  | 'type-error'
  | 'syntax-error'
  | 'unknown-reference'
  | 'engine-error';

export const ENGINE_ERROR_SENTENCES: Readonly<Record<EngineErrorCode, string>> = {
  timeout: 'The query took too long and was cancelled.',
  cancelled: 'The query was cancelled.',
  'permission-denied': 'The query is not allowed on this datasource.',
  'type-error': 'A value could not be converted, or is out of range, for the type the query asks for.',
  'syntax-error': 'The query could not be parsed; check the SQL syntax.',
  'unknown-reference':
    'The query references a table, column or function that does not exist; check the schema.',
  'engine-error': 'The query failed in the engine.',
};

const ENGINE_ERROR_PATTERNS: ReadonlyArray<readonly [EngineErrorCode, RegExp]> = [
  ['timeout', /timed? ?out|timeout|statement_timeout|interrupt/i],
  ['cancelled', /cancel|abort/i],
  ['permission-denied', /permission denied|not authori[sz]ed|access denied|forbidden/i],
  [
    'type-error',
    /conversion error|invalid input|could not convert|could not parse|out of range|overflow|cast/i,
  ],
  ['syntax-error', /parser error|syntax error/i],
  [
    'unknown-reference',
    /binder error|catalog error|does not exist|not found|no such|unknown (column|table|function)/i,
  ],
];

export function classifyEngineError(message: string): EngineErrorCode {
  return ENGINE_ERROR_PATTERNS.find(([, pattern]) => pattern.test(message))?.[0] ?? 'engine-error';
}
