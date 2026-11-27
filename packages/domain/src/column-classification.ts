import type { ColumnClassification } from './agent-contracts';

export interface ClassifiableColumn {
  datasourceId: string;
  table: string;
  column: string;
  type: string;
}

export interface UserColumnTag {
  datasourceId: string;
  table: string;
  column: string;
  sensitive: boolean;
}

const SENSITIVE_NAME_PATTERNS: readonly RegExp[] = [
  /(^|_)e_?mails?(_|$)|emailaddress/,
  /(^|_)(phone|telephone|tel|mobile|cellphone|msisdn|fax)(_|$)|phonenumber/,
  /(^|_)(first|last|full|given|family|middle|maiden|display|nick|fore|sur)_?names?(_|$)/,
  /(^|_)(customer|client|contact|person|employee|patient|user|owner|holder|cardholder)_name(_|$)/,
  /(^|_)(surname|forename|firstname|lastname|fullname|username)(_|$)/,
  /(^|_)(address|addr|street|zip|zipcode|postal|postcode|postalcode)(_|$)|address_?line/,
  /(^|_)(ssn|nino|nir|insee|social_security|national_id|nationalid|national_insurance)/,
  /(^|_)(iban|bic|swift|account_number|accountnumber|routing_number|card_number|cardnumber|credit_card|creditcard|cc_number|pan|cvv|cvc)(_|$)/,
  /(^|_)(ip|ipv4|ipv6|ip_address|ip_addr|ipaddress|remote_addr|client_ip)(_|$)/,
  /(^|_)(dob|birthdate|birthday|birth_date|date_of_birth|birth_day)(_|$)/,
  /(^|_)passport/,
  /(^|_)(tax_id|taxid|tin|tax_number|tax_identification|vat_number)(_|$)/,
  /(^|_)(driver_?licen[cs]e|licen[cs]e_number)(_|$)/,
];

const SENSITIVE_TYPES = new Set(['inet', 'cidr', 'macaddr', 'macaddr8']);

function normalizeColumnName(column: string): string {
  return column
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function isLikelyPersonalData(column: Pick<ClassifiableColumn, 'column' | 'type'>): boolean {
  if (SENSITIVE_TYPES.has(column.type.trim().toLowerCase())) return true;
  const name = normalizeColumnName(column.column);
  return SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

export function detectSensitiveColumns(columns: readonly ClassifiableColumn[]): ColumnClassification[] {
  return columns.filter(isLikelyPersonalData).map(({ datasourceId, table, column }) => ({
    datasourceId,
    table,
    column,
    sensitive: true,
    reason: 'detector',
  }));
}

function classificationKey(column: { datasourceId: string; table: string; column: string }): string {
  return [column.datasourceId, column.table.toLowerCase(), column.column.toLowerCase()].join('\u0000');
}

export function mergeClassifications(
  detected: readonly ColumnClassification[],
  userTags: readonly UserColumnTag[],
): ColumnClassification[] {
  const merged = new Map<string, ColumnClassification>();
  for (const classification of detected) merged.set(classificationKey(classification), classification);
  for (const tag of userTags) {
    merged.set(classificationKey(tag), { ...tag, reason: 'user' });
  }
  return [...merged.values()];
}

export function classifyColumns(
  columns: readonly ClassifiableColumn[],
  userTags: readonly UserColumnTag[] = [],
): ColumnClassification[] {
  return mergeClassifications(detectSensitiveColumns(columns), userTags);
}
