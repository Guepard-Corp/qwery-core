export type ReferenceScanRefusal =
  | { code: 'external-access'; name: string }
  | { code: 'row-reference'; name: string }
  | { code: 'derived-relation' }
  | { code: 'sensitive-value'; column: string };

type TokenKind = 'word' | 'quoted' | 'string' | 'number' | 'punct';

interface Token {
  kind: TokenKind;
  text: string;
  group: number;
}

const CLAUSE_ENDS = new Set([
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'qualify',
  'window',
  'union',
  'except',
  'intersect',
  'fetch',
]);

const NOT_AN_ALIAS = new Set([
  ...CLAUSE_ENDS,
  'join',
  'on',
  'using',
  'left',
  'right',
  'inner',
  'outer',
  'full',
  'cross',
  'natural',
  'positional',
  'asof',
  'semi',
  'anti',
  'lateral',
  'sample',
  'tablesample',
]);

const EXTERNAL_ACCESS_FUNCTIONS = new Set([
  'glob',
  'sniff_csv',
  'query',
  'query_table',
  'getenv',
  'st_read',
  'st_read_meta',
  'load_aws_credentials',
]);

const EXTERNAL_ACCESS_PATTERNS = [
  /^read_/,
  /^http/,
  /_scan$/,
  /^parquet_/,
  /^iceberg_/,
  /^delta_/,
  /^json_scan/,
];

export function isExternalAccessFunction(name: string): boolean {
  const normalized = name.toLowerCase();
  return (
    EXTERNAL_ACCESS_FUNCTIONS.has(normalized) ||
    EXTERNAL_ACCESS_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

function externalAccessOf(tokens: Token[]): ReferenceScanRefusal | undefined {
  const queries = queryGroups(tokens);
  for (const [index, token] of tokens.entries()) {
    if (isName(token) && isPunct(tokens[index + 1], '(') && isExternalAccessFunction(token.text)) {
      return { code: 'external-access', name: token.text };
    }
    const previous = tokens[index - 1];
    const followsRelationKeyword =
      (isWord(previous, 'from') || isWord(previous, 'join')) && queries.has(previous?.group ?? -1);
    if (token.kind === 'string' && followsRelationKeyword) {
      return { code: 'external-access', name: 'file' };
    }
  }
  return undefined;
}

const DERIVED_RELATION_WORDS = new Set(['lateral', 'unnest', 'values']);

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const groups: number[] = [0];
  let nextGroup = 1;
  let index = 0;
  while (index < sql.length) {
    const ch = sql[index] ?? '';
    if (/\s/.test(ch)) {
      index++;
      continue;
    }
    if (ch === "'") {
      let end = index + 1;
      while (end < sql.length) {
        if (sql[end] === "'" && sql[end + 1] === "'") end += 2;
        else if (sql[end] === "'") break;
        else end++;
      }
      tokens.push({ kind: 'string', text: sql.slice(index, end + 1), group: groups.at(-1) ?? 0 });
      index = end + 1;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const end = sql.indexOf(ch, index + 1);
      const close = end < 0 ? sql.length : end;
      tokens.push({
        kind: 'quoted',
        text: sql.slice(index + 1, close).toLowerCase(),
        group: groups.at(-1) ?? 0,
      });
      index = close + 1;
      continue;
    }
    const word = sql.slice(index).match(/^[A-Za-z_][\w$]*/)?.[0];
    if (word) {
      tokens.push({ kind: 'word', text: word.toLowerCase(), group: groups.at(-1) ?? 0 });
      index += word.length;
      continue;
    }
    const number = sql.slice(index).match(/^\d+(\.\d+)?/)?.[0];
    if (number) {
      tokens.push({ kind: 'number', text: number, group: groups.at(-1) ?? 0 });
      index += number.length;
      continue;
    }
    const punct = sql.startsWith('::', index) ? '::' : ch;
    if (punct === ')' && groups.length > 1) groups.pop();
    tokens.push({ kind: 'punct', text: punct, group: groups.at(-1) ?? 0 });
    if (punct === '(') groups.push(nextGroup++);
    index += punct.length;
  }
  return tokens;
}

function isName(token: Token | undefined): token is Token {
  return token?.kind === 'word' || token?.kind === 'quoted';
}

function isPunct(token: Token | undefined, text: string): boolean {
  return token?.kind === 'punct' && token.text === text;
}

function isWord(token: Token | undefined, text: string): boolean {
  return token?.kind === 'word' && token.text === text;
}

interface RelationScan {
  names: Set<string>;
  relationTokens: Set<number>;
  isDerived: boolean;
  hasColumnAliases: boolean;
}

function queryGroups(tokens: Token[]): Set<number> {
  const groups = new Set<number>();
  tokens.forEach((token, index) => {
    const opensQuery = index === 0 || isPunct(tokens[index - 1], '(');
    if (opensQuery && (isWord(token, 'select') || isWord(token, 'with'))) groups.add(token.group);
  });
  return groups;
}

function scanRelation(tokens: Token[], start: number, scan: RelationScan): number {
  const first = tokens[start];
  if (!isName(first) || DERIVED_RELATION_WORDS.has(first.text) || isPunct(tokens[start + 1], '(')) {
    scan.isDerived = true;
    return start + 1;
  }
  let index = start;
  let last = first;
  scan.relationTokens.add(index);
  while (isPunct(tokens[index + 1], '.') && isName(tokens[index + 2])) {
    index += 2;
    last = tokens[index] as Token;
    scan.relationTokens.add(index - 2);
    scan.relationTokens.add(index);
  }
  scan.names.add(last.text);
  if (isPunct(tokens[index + 1], '(')) {
    scan.isDerived = true;
    return index + 1;
  }
  index++;
  if (isWord(tokens[index], 'as')) index++;
  const alias = tokens[index];
  if (isName(alias) && !(alias.kind === 'word' && NOT_AN_ALIAS.has(alias.text))) {
    scan.names.add(alias.text);
    scan.relationTokens.add(index);
    index++;
    if (isPunct(tokens[index], '(')) {
      scan.hasColumnAliases = true;
      const listGroup = tokens[index]?.group ?? 0;
      index++;
      while (index < tokens.length && !(isPunct(tokens[index], ')') && tokens[index]?.group === listGroup)) {
        scan.relationTokens.add(index);
        index++;
      }
    }
  }
  return index;
}

function scanRelations(tokens: Token[]): RelationScan {
  const scan: RelationScan = {
    names: new Set(),
    relationTokens: new Set(),
    isDerived: tokens.some((token) => isWord(token, 'with')),
    hasColumnAliases: false,
  };
  const queries = queryGroups(tokens);
  const inFromList = new Set<number>();
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] as Token;
    const isClauseWord = token.kind === 'word' && queries.has(token.group);
    if (isClauseWord && (token.text === 'from' || token.text === 'join')) {
      if (token.text === 'from') inFromList.add(token.group);
      index = scanRelation(tokens, index + 1, scan);
      continue;
    }
    if (isClauseWord && CLAUSE_ENDS.has(token.text)) inFromList.delete(token.group);
    if (isPunct(token, ',') && inFromList.has(token.group)) {
      index = scanRelation(tokens, index + 1, scan);
      continue;
    }
    index++;
  }
  return scan;
}

function isDirectCountArgument(tokens: Token[], index: number): boolean {
  if (!isPunct(tokens[index + 1], ')')) return false;
  let start = index;
  while (isPunct(tokens[start - 1], '.') && isName(tokens[start - 2])) start -= 2;
  if (isWord(tokens[start - 1], 'distinct')) start--;
  return (
    isPunct(tokens[start - 1], '(') && isWord(tokens[start - 2], 'count') && !isPunct(tokens[start - 3], '.')
  );
}

function isNotAReference(tokens: Token[], index: number, relations: RelationScan): boolean {
  const previous = tokens[index - 1];
  return (
    relations.relationTokens.has(index) ||
    isWord(previous, 'as') ||
    isPunct(previous, '::') ||
    isPunct(tokens[index + 1], '(')
  );
}

export function scanStatementReferences(
  sql: string,
  sensitiveColumns: ReadonlySet<string>,
): ReferenceScanRefusal | undefined {
  const tokens = tokenize(sql);
  const external = externalAccessOf(tokens);
  if (external) return external;
  const relations = scanRelations(tokens);
  const hasSensitiveColumns = sensitiveColumns.size > 0;
  if (hasSensitiveColumns && (relations.isDerived || relations.hasColumnAliases)) {
    return { code: 'derived-relation' };
  }
  for (const [index, token] of tokens.entries()) {
    if (!isName(token) || isNotAReference(tokens, index, relations)) continue;
    const isQualifier = isPunct(tokens[index + 1], '.');
    const isQualified = isPunct(tokens[index - 1], '.');
    if (!isQualifier && !isQualified && relations.names.has(token.text)) {
      return { code: 'row-reference', name: token.text };
    }
    if (isQualifier && relations.names.has(token.text)) continue;
    if (sensitiveColumns.has(token.text) && !isDirectCountArgument(tokens, index)) {
      return { code: 'sensitive-value', column: token.text };
    }
  }
  return undefined;
}
