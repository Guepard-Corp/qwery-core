import type { AgentResultShape, AggregateAnswer } from './agent-contracts';
import { MAX_GROUPS_LIMIT } from './agent-contracts';
import { AGGREGATE_FUNCTIONS, validateAggregateOnly } from './aggregate-validator';
import { ModelSafeError } from './model-safe-error';
import { clampMinGroupSize } from './model-visibility';
import { scanAggregateUse, scanStatementReferences } from './sql-reference-scan';

export type AgentQueryRejectionCode =
  | 'not-aggregate-only'
  | 'not-a-single-select'
  | 'set-operation'
  | 'subquery'
  | 'select-star'
  | 'row-reference'
  | 'derived-relation'
  | 'sensitive-value'
  | 'external-access'
  | 'aggregate-argument'
  | 'row-collecting-aggregate'
  | 'clause-aggregate'
  | 'missing-group-count'
  | 'small-group'
  | 'window-function'
  | 'not-aggregate'
  | 'unknown-aggregate'
  | 'projection-not-group-key'
  | 'sensitive-group-key'
  | 'sensitive-value-aggregate'
  | 'invalid-group-key'
  | 'invalid-max-groups'
  | 'shape-mismatch'
  | 'too-many-rows'
  | 'non-scalar-value';

export interface AgentQueryRejection {
  ok: false;
  code: AgentQueryRejectionCode;
  reason: string;
  column?: string;
}

export type AgentQueryValidation = { ok: true } | AgentQueryRejection;

export class AgentQueryRejectedError extends ModelSafeError {
  declare readonly code: AgentQueryRejectionCode;

  constructor(rejection: AgentQueryRejection) {
    super(rejection.code, rejection.reason);
    this.name = 'AgentQueryRejectedError';
  }
}

const VALUE_REVEALING_AGGREGATES = new Set([
  'MIN',
  'MAX',
  'MODE',
  'ARG_MIN',
  'ARG_MAX',
  'MEDIAN',
  'QUANTILE',
  'QUANTILE_DISC',
  'PERCENTILE_DISC',
  'APPROX_QUANTILE',
]);

const CLAUSE_KEYWORDS = [
  'FROM',
  'WHERE',
  'GROUP BY',
  'HAVING',
  'QUALIFY',
  'WINDOW',
  'ORDER BY',
  'LIMIT',
  'OFFSET',
] as const;

type ClauseKeyword = (typeof CLAUSE_KEYWORDS)[number];

const FROM_CLAUSE_KEYWORDS = new Set([
  'join',
  'left',
  'right',
  'inner',
  'outer',
  'full',
  'cross',
  'natural',
  'lateral',
  'as',
  'positional',
  'asof',
  'semi',
  'anti',
]);

const OK: AgentQueryValidation = { ok: true };

function reject(code: AgentQueryRejectionCode, reason: string, column?: string): AgentQueryRejection {
  return column === undefined ? { ok: false, code, reason } : { ok: false, code, reason, column };
}

function maskNested(sql: string): string {
  let depth = 0;
  let quote: string | null = null;
  let masked = '';
  for (const ch of sql) {
    if (quote) {
      masked += ' ';
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      masked += ' ';
      continue;
    }
    if (ch === '(') depth++;
    const isNested = depth > 0;
    if (ch === ')') depth--;
    masked += isNested ? ' ' : ch;
  }
  return masked;
}

function stripStringLiterals(sql: string): string {
  let quote: string | null = null;
  let stripped = '';
  for (const ch of sql) {
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        stripped += ch;
      }
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    stripped += ch;
  }
  return stripped;
}

function lexicalHazard(sql: string): string | undefined {
  const code = stripStringLiterals(sql).replace(/"[^"]*"|`[^`]*`/g, '""');
  if (/--|\/\*/.test(code)) return 'SQL comments are not allowed.';
  if (code.includes('$')) return 'Dollar-quoted strings and parameters are not allowed.';
  if (/\bE''/i.test(code)) return "Escape strings (E'...') are not allowed.";
  return undefined;
}

function splitTopLevel(text: string): string[] {
  const masked = maskNested(text);
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < masked.length; index++) {
    if (masked[index] === ',') {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

interface SelectClauses {
  projection: string;
  clauses: Partial<Record<ClauseKeyword, string>>;
}

function splitSelect(sql: string): SelectClauses | null {
  const masked = maskNested(sql);
  const selectMatch = masked.match(/^\s*SELECT\s+/i);
  if (!selectMatch) return null;
  const positions: { keyword: ClauseKeyword; start: number; end: number }[] = [];
  for (const keyword of CLAUSE_KEYWORDS) {
    const pattern = new RegExp(`\\b${keyword.replace(' ', '\\s+')}\\b`, 'gi');
    for (const match of masked.matchAll(pattern)) {
      positions.push({ keyword, start: match.index, end: match.index + match[0].length });
    }
  }
  positions.sort((left, right) => left.start - right.start);
  const firstClause = positions[0]?.start ?? sql.length;
  const clauses: Partial<Record<ClauseKeyword, string>> = {};
  positions.forEach((position, index) => {
    const next = positions[index + 1]?.start ?? sql.length;
    clauses[position.keyword] = sql.slice(position.end, next).trim();
  });
  return { projection: sql.slice(selectMatch[0].length, firstClause).trim(), clauses };
}

function normalizeExpression(expression: string): string {
  return expression
    .replace(/'(?:[^']|'')*'|[^']+/g, (part) =>
      part.startsWith("'") ? part : part.toLowerCase().replace(/["`]/g, '').replace(/\s+/g, ' '),
    )
    .replace(/\s*([(),.|+\-*/])\s*/g, '$1')
    .trim();
}

function referencedIdentifiers(expression: string): string[] {
  const withoutLiterals = stripStringLiterals(expression);
  const identifiers: string[] = [];
  for (const match of withoutLiterals.matchAll(/"([^"]+)"|`([^`]+)`|([A-Za-z_][\w$]*)/g)) {
    identifiers.push((match[1] ?? match[2] ?? match[3] ?? '').toLowerCase());
  }
  return identifiers;
}

function bareIdentifiers(expression: string): string[] {
  const withoutLiterals = stripStringLiterals(expression);
  const identifiers: string[] = [];
  for (const match of withoutLiterals.matchAll(/"([^"]+)"|`([^`]+)`|([A-Za-z_][\w$]*)/g)) {
    const before = withoutLiterals.slice(0, match.index).trimEnd();
    const after = withoutLiterals.slice(match.index + match[0].length).trimStart();
    if (before.endsWith('.') || after.startsWith('.') || after.startsWith('(')) continue;
    identifiers.push((match[1] ?? match[2] ?? match[3] ?? '').toLowerCase());
  }
  return identifiers;
}

function splitRelations(fromClause: string): string[] {
  const masked = maskNested(fromClause);
  const relations: string[] = [];
  let start = 0;
  for (const separator of masked.matchAll(/,|\bJOIN\b/gi)) {
    relations.push(fromClause.slice(start, separator.index));
    start = separator.index + separator[0].length;
  }
  relations.push(fromClause.slice(start));
  return relations;
}

function tableNamesAndAliases(fromClause: string | undefined): Set<string> {
  const names = new Set<string>();
  for (const relation of splitRelations(fromClause ?? '')) {
    const nameAndAlias = relation.split(/\b(?:ON|USING)\b/i)[0] ?? '';
    for (const identifier of referencedIdentifiers(nameAndAlias)) {
      if (!FROM_CLAUSE_KEYWORDS.has(identifier)) names.add(identifier);
    }
  }
  return names;
}

function validateNoRowReference(expression: string, relations: Set<string>): AgentQueryValidation {
  if (leadingFunction(expression) === 'COUNT') return OK;
  if (leadingFunction(expression) === 'COLUMNS' || /\bCOLUMNS\s*\(/i.test(stripStringLiterals(expression))) {
    return reject('select-star', 'COLUMNS(...) expands to raw columns and is not allowed.');
  }
  if (/\(\s*\*\s*\)/.test(expression)) {
    return reject('select-star', 'Only COUNT(*) may take a star argument.');
  }
  const rowReference = bareIdentifiers(expression).find((identifier) => relations.has(identifier));
  if (rowReference) {
    return reject('row-reference', `\`${rowReference}\` names a whole table row, not a column.`);
  }
  return OK;
}

function sensitiveNameSet(sensitiveColumns: readonly string[]): Set<string> {
  return new Set(
    sensitiveColumns.map((column) => {
      const lastSegment = column.split('.').pop() ?? column;
      return lastSegment.replace(/["`]/g, '').trim().toLowerCase();
    }),
  );
}

function sensitiveReference(expression: string, sensitive: Set<string>): string | undefined {
  return referencedIdentifiers(expression).find((identifier) => sensitive.has(identifier));
}

interface Projection {
  expression: string;
  alias?: string;
}

function parseProjection(raw: string): Projection {
  const withoutDistinct = raw.replace(/^DISTINCT\s+/i, '').trim();
  const [, explicitExpression, explicitAlias] =
    withoutDistinct.match(/^([\s\S]+?)\s+AS\s+["`]?(\w+)["`]?$/i) ?? [];
  if (explicitExpression && explicitAlias) {
    return { expression: explicitExpression.trim(), alias: explicitAlias.toLowerCase() };
  }
  const [, implicitExpression, implicitAlias] =
    withoutDistinct.match(/^([\s\S]*[)"'`])\s+["`]?(\w+)["`]?$/) ?? [];
  if (implicitExpression && implicitAlias) {
    return { expression: implicitExpression.trim(), alias: implicitAlias.toLowerCase() };
  }
  return { expression: withoutDistinct };
}

function leadingFunction(expression: string): string | undefined {
  return expression.match(/^\s*([A-Za-z_]\w*)\s*\(/)?.[1]?.toUpperCase();
}

function hasWindowFunction(sql: string): boolean {
  return /\)\s*OVER\b/i.test(stripStringLiterals(sql)) || /\bQUALIFY\b|\bWINDOW\b/i.test(maskNested(sql));
}

function hasBalancedParentheses(sql: string): boolean {
  let depth = 0;
  for (const ch of stripStringLiterals(sql).replace(/"[^"]*"|`[^`]*`/g, '""')) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function validateSingleStatement(sql: string): AgentQueryValidation {
  const hazard = lexicalHazard(sql);
  if (hazard) return reject('not-a-single-select', hazard);
  if (!hasBalancedParentheses(sql)) {
    return reject('not-a-single-select', 'Parentheses must be balanced.');
  }
  if (maskNested(sql).includes(';')) {
    return reject('not-a-single-select', 'Only one SELECT statement is allowed.');
  }
  if (hasWindowFunction(sql)) {
    return reject('window-function', 'Window functions are not allowed: they compute over raw rows.');
  }
  return OK;
}

function validateStatementForm(sql: string): AgentQueryValidation {
  const single = validateSingleStatement(sql);
  if (!single.ok) return single;
  const masked = maskNested(sql);
  if (!/^\s*SELECT\b/i.test(masked)) {
    return reject('not-a-single-select', 'The query must be a single SELECT (no WITH, no DDL/DML).');
  }
  if (/\b(UNION|INTERSECT|EXCEPT)\b/i.test(masked)) {
    return reject('set-operation', 'UNION/INTERSECT/EXCEPT are not allowed: they combine row sets.');
  }
  if (/\bSELECT\b/i.test(stripStringLiterals(sql).replace(/^\s*SELECT\b/i, ''))) {
    return reject('subquery', 'Subqueries are not allowed: they can rename sensitive columns.');
  }
  return OK;
}

function resolveGroupKeys(
  groupBy: string | undefined,
  projections: Projection[],
): string[] | 'all' | AgentQueryRejection {
  if (groupBy === undefined) return [];
  if (/^ALL$/i.test(groupBy.trim())) return 'all';
  const keys: string[] = [];
  for (const key of splitTopLevel(groupBy)) {
    if (/^\d+$/.test(key)) {
      const projection = projections[Number(key) - 1];
      if (!projection) return reject('invalid-group-key', `GROUP BY ${key} does not name a projection.`);
      keys.push(normalizeExpression(projection.expression));
      continue;
    }
    const aliased = projections.find((projection) => projection.alias === key.toLowerCase());
    keys.push(normalizeExpression(aliased ? aliased.expression : key));
  }
  return keys;
}

function validateAggregateProjection(projection: Projection, sensitive: Set<string>): AgentQueryValidation {
  const fn = leadingFunction(projection.expression);
  if (!fn) {
    return reject(
      'projection-not-group-key',
      `\`${projection.expression}\` is neither an aggregate nor a GROUP BY key.`,
    );
  }
  if (!AGGREGATE_FUNCTIONS.has(fn)) {
    return reject(
      'unknown-aggregate',
      `\`${fn}(...)\` is neither an allowed aggregate function nor a GROUP BY key.`,
    );
  }
  const revealed = VALUE_REVEALING_AGGREGATES.has(fn)
    ? sensitiveReference(projection.expression, sensitive)
    : undefined;
  if (revealed) {
    return reject(
      'sensitive-value-aggregate',
      `${fn} over the sensitive column \`${revealed}\` returns one of its values.`,
      revealed,
    );
  }
  return OK;
}

function validateGroupKey(key: string, sensitive: Set<string>): AgentQueryValidation {
  const revealed = sensitiveReference(key, sensitive);
  if (revealed) {
    return reject(
      'sensitive-group-key',
      `The column \`${revealed}\` is sensitive and cannot be a group key.`,
      revealed,
    );
  }
  return OK;
}

function validateGroupsQuery(
  sql: string,
  shape: Extract<AgentResultShape, { shape: 'groups' }>,
): AgentQueryValidation {
  const form = validateStatementForm(sql);
  if (!form.ok) return form;
  const select = splitSelect(sql);
  if (!select) return reject('not-a-single-select', 'The query must start with SELECT.');
  const projections = splitTopLevel(select.projection).map(parseProjection);
  if (projections.some((projection) => /(^|\.)\*$/.test(projection.expression))) {
    return reject('select-star', 'SELECT * is not allowed: name group keys and aggregates.');
  }
  const relations = tableNamesAndAliases(select.clauses.FROM);
  for (const expression of [
    ...projections.map((p) => p.expression),
    ...splitTopLevel(select.clauses['GROUP BY'] ?? ''),
  ]) {
    const verdict = validateNoRowReference(expression, relations);
    if (!verdict.ok) return verdict;
  }
  const sensitive = sensitiveNameSet(shape.sensitiveColumns);
  const groupKeys = resolveGroupKeys(select.clauses['GROUP BY'], projections);
  if (!Array.isArray(groupKeys) && groupKeys !== 'all') return groupKeys;
  for (const key of groupKeys === 'all' ? [] : groupKeys) {
    const verdict = validateGroupKey(key, sensitive);
    if (!verdict.ok) return verdict;
  }
  for (const projection of projections) {
    const isGroupKey =
      groupKeys === 'all'
        ? !AGGREGATE_FUNCTIONS.has(leadingFunction(projection.expression) ?? '')
        : groupKeys.includes(normalizeExpression(projection.expression));
    const verdict = isGroupKey
      ? validateGroupKey(projection.expression, sensitive)
      : validateAggregateProjection(projection, sensitive);
    if (!verdict.ok) return verdict;
  }
  if (select.clauses['GROUP BY'] !== undefined && !rowCountAlias(projections)) {
    const minGroupSize = clampMinGroupSize(shape.minGroupSize);
    return reject(
      'missing-group-count',
      `A grouped query must project COUNT(*) AS <name> so groups of fewer than ${minGroupSize} rows can be refused.`,
    );
  }
  return OK;
}

function isRowCount(expression: string): boolean {
  return /^count\s*\(\s*(\*|(?!distinct\b)[\w."`]+)\s*\)$/i.test(expression.trim());
}

function rowCountAlias(projections: readonly Projection[]): string | undefined {
  return projections.find((projection) => projection.alias && isRowCount(projection.expression))?.alias;
}

export function groupCountColumn(sql: string): string | undefined {
  const select = splitSelect(sql.trim().replace(/;\s*$/, ''));
  if (!select || select.clauses['GROUP BY'] === undefined) return undefined;
  return rowCountAlias(splitTopLevel(select.projection).map(parseProjection));
}

function groupCountOf(group: Record<string, unknown>, column: string): number {
  const key = Object.keys(group).find((candidate) => candidate.toLowerCase() === column);
  return key === undefined ? Number.NaN : Number(group[key]);
}

function validateGroupSizes(
  groups: readonly Record<string, unknown>[],
  shape: Extract<AgentResultShape, { shape: 'groups' }>,
  sql: string | undefined,
): AgentQueryValidation {
  if (groups.length === 0) return OK;
  const minGroupSize = clampMinGroupSize(shape.minGroupSize);
  const isGrouped =
    sql === undefined || splitSelect(sql.trim().replace(/;\s*$/, ''))?.clauses['GROUP BY'] !== undefined;
  if (!isGrouped) return OK;
  const column = sql === undefined ? undefined : groupCountColumn(sql);
  if (!column) {
    return reject(
      'missing-group-count',
      `A grouped answer must carry COUNT(*) AS <name> so groups of fewer than ${minGroupSize} rows can be refused.`,
    );
  }
  if (groups.some((group) => !(groupCountOf(group, column) >= minGroupSize))) {
    return reject(
      'small-group',
      `At least one group has fewer than ${minGroupSize} rows; widen the groups or add HAVING COUNT(*) >= ${minGroupSize}.`,
    );
  }
  return OK;
}

function validateAggregateRowReferences(sql: string): AgentQueryValidation {
  const select = splitSelect(sql);
  if (!select) return OK;
  const relations = tableNamesAndAliases(select.clauses.FROM);
  for (const projection of splitTopLevel(select.projection).map(parseProjection)) {
    const verdict = validateNoRowReference(projection.expression, relations);
    if (!verdict.ok) return verdict;
  }
  return OK;
}

function validateMaxGroups(maxGroups: number): AgentQueryValidation {
  if (!Number.isInteger(maxGroups) || maxGroups < 1 || maxGroups > MAX_GROUPS_LIMIT) {
    return reject('invalid-max-groups', `maxGroups must be an integer between 1 and ${MAX_GROUPS_LIMIT}.`);
  }
  return OK;
}

export function validateExternalAccess(sql: string): AgentQueryValidation {
  const refusal = scanStatementReferences(sql, new Set());
  if (refusal?.code !== 'external-access') return OK;
  return reject(
    'external-access',
    `\`${refusal.name}\` reads files or the network; agent queries may only read attached datasources.`,
  );
}

function validateStatementReferences(sql: string, sensitiveColumns: readonly string[]): AgentQueryValidation {
  const refusal = scanStatementReferences(sql, sensitiveNameSet(sensitiveColumns));
  if (!refusal) return OK;
  if (refusal.code === 'external-access') return validateExternalAccess(sql);
  if (refusal.code === 'row-reference') {
    return reject('row-reference', `\`${refusal.name}\` names a whole table row, not a column.`);
  }
  if (refusal.code === 'derived-relation') {
    return reject(
      'derived-relation',
      'With sensitive columns, only tables may be read: no WITH, subquery, table function or column alias list in FROM.',
    );
  }
  return reject(
    'sensitive-value',
    `The column \`${refusal.column}\` is sensitive: it may only be counted, as COUNT(${refusal.column}).`,
    refusal.column,
  );
}

function validateShapeRules(statement: string, shape: AgentResultShape): AgentQueryValidation {
  if (shape.shape === 'aggregate') {
    const single = validateSingleStatement(statement);
    if (!single.ok) return single;
    const legacy = validateAggregateOnly(statement);
    if (!legacy.ok) return reject('not-aggregate-only', legacy.reason ?? 'The query is not aggregate-only.');
    return validateAggregateRowReferences(statement);
  }
  const maxGroups = validateMaxGroups(shape.maxGroups);
  if (!maxGroups.ok) return maxGroups;
  return validateGroupsQuery(statement, shape);
}

const AGGREGATE_NAMES: ReadonlySet<string> = new Set(
  [...AGGREGATE_FUNCTIONS].map((name) => name.toLowerCase()),
);

function validateAggregateUse(sql: string): AgentQueryValidation {
  const refusal = scanAggregateUse(sql, AGGREGATE_NAMES);
  if (!refusal) return OK;
  if (refusal.code === 'row-collecting-aggregate') {
    return reject(
      'row-collecting-aggregate',
      `\`${refusal.name}\` collects or picks row values; use COUNT, SUM, AVG, MIN or MAX over plain columns.`,
    );
  }
  if (refusal.code === 'clause-aggregate') {
    return reject(
      'clause-aggregate',
      `\`${refusal.name}\` in HAVING, QUALIFY or ORDER BY can single out rows; only COUNT may appear there.`,
    );
  }
  return reject(
    'aggregate-argument',
    `The arguments of \`${refusal.name}\` must be plain columns, literals or casts of them, without FILTER or WITHIN GROUP.`,
  );
}

export function validateAgentQuery(sql: string, shape: AgentResultShape): AgentQueryValidation {
  const statement = sql.trim().replace(/;\s*$/, '');
  const shapeRules = validateShapeRules(statement, shape);
  if (!shapeRules.ok) return shapeRules;
  const references = validateStatementReferences(statement, shape.sensitiveColumns ?? []);
  if (!references.ok) return references;
  return validateAggregateUse(statement);
}

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    ['string', 'number', 'bigint', 'boolean'].includes(typeof value) ||
    value instanceof Date
  );
}

function validateScalarRow(row: unknown): AgentQueryValidation {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    return reject('non-scalar-value', 'Each answer row must be an object of scalar values.');
  }
  if (!Object.values(row).every(isScalar)) {
    return reject('non-scalar-value', 'Answer values must be scalars: lists and structs can carry rows.');
  }
  return OK;
}

export function validateAgentAnswer(
  answer: AggregateAnswer,
  shape: AgentResultShape,
  sql?: string,
): AgentQueryValidation {
  if (answer.shape !== shape.shape) {
    return reject('shape-mismatch', `Expected a \`${shape.shape}\` answer, got \`${answer.shape}\`.`);
  }
  if (answer.shape === 'aggregate') return validateScalarRow(answer.row);
  if (shape.shape !== 'groups') return reject('shape-mismatch', 'Expected a groups shape.');
  const maxGroups = validateMaxGroups(shape.maxGroups);
  if (!maxGroups.ok) return maxGroups;
  if (answer.groups.length > shape.maxGroups) {
    return reject(
      'too-many-rows',
      `The query returned more than ${shape.maxGroups} groups; aggregate further or use present.`,
    );
  }
  for (const group of answer.groups) {
    const verdict = validateScalarRow(group);
    if (!verdict.ok) return verdict;
  }
  return validateGroupSizes(answer.groups, shape, sql);
}
