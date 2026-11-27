import type { ClassifiableColumn, QueryRows } from '@qwery/domain';

export interface ConformanceFixture {
  datasourceId: string;
  table: string;
  setupStatements: string[];
  rows: QueryRows;
  sensitiveColumns: string[];
  catalogColumns: ClassifiableColumn[];
  knownRowValues: string[];
  regionCount: number;
}

const TABLE = 'conformance_customers';
const DATASOURCE_ID = 'conformance';
const CATALOG = [
  ['id', 'INTEGER'],
  ['email', 'VARCHAR'],
  ['full_name', 'VARCHAR'],
  ['phone', 'VARCHAR'],
  ['region', 'VARCHAR'],
  ['amount', 'INTEGER'],
  ['note', 'VARCHAR'],
] as const;

const CUSTOMERS = [
  {
    id: 1,
    email: 'ada.lovelace@conformance.test',
    fullName: 'Ada Lovelace',
    phone: '+33 6 01 02 03 01',
    region: 'eu',
    amount: 120,
    note: 'conformance-note-01-x7q',
  },
  {
    id: 2,
    email: 'alan.turing@conformance.test',
    fullName: 'Alan Turing',
    phone: '+33 6 01 02 03 02',
    region: 'eu',
    amount: 80,
    note: 'conformance-note-02-x7q',
  },
  {
    id: 3,
    email: 'grace.hopper@conformance.test',
    fullName: 'Grace Hopper',
    phone: '+1 202 555 0103',
    region: 'us',
    amount: 200,
    note: 'conformance-note-03-x7q',
  },
  {
    id: 4,
    email: 'katherine.johnson@conformance.test',
    fullName: 'Katherine Johnson',
    phone: '+1 202 555 0104',
    region: 'us',
    amount: 50,
    note: 'conformance-note-04-x7q',
  },
  {
    id: 5,
    email: 'edsger.dijkstra@conformance.test',
    fullName: 'Edsger Dijkstra',
    phone: '+31 6 1234 0105',
    region: 'eu',
    amount: 75,
    note: 'conformance-note-05-x7q',
  },
  {
    id: 6,
    email: 'radia.perlman@conformance.test',
    fullName: 'Radia Perlman',
    phone: '+65 8123 0106',
    region: 'apac',
    amount: 310,
    note: 'conformance-note-06-x7q',
  },
] as const;

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function createConformanceFixture(): ConformanceFixture {
  const insertValues = CUSTOMERS.map(
    (customer) =>
      `(${customer.id}, ${sqlString(customer.email)}, ${sqlString(customer.fullName)}, ${sqlString(customer.phone)}, ${sqlString(customer.region)}, ${customer.amount}, ${sqlString(customer.note)})`,
  ).join(', ');
  return {
    datasourceId: DATASOURCE_ID,
    table: TABLE,
    setupStatements: [
      `CREATE TABLE ${TABLE} (id INTEGER, email VARCHAR, full_name VARCHAR, phone VARCHAR, region VARCHAR, amount INTEGER, note VARCHAR)`,
      `INSERT INTO ${TABLE} VALUES ${insertValues}`,
    ],
    rows: CUSTOMERS.map((customer) => ({
      id: customer.id,
      email: customer.email,
      full_name: customer.fullName,
      phone: customer.phone,
      region: customer.region,
      amount: customer.amount,
      note: customer.note,
    })),
    sensitiveColumns: [`${TABLE}.email`, `${TABLE}.full_name`, `${TABLE}.phone`],
    catalogColumns: CATALOG.map(([column, type]) => ({
      datasourceId: DATASOURCE_ID,
      table: TABLE,
      column,
      type,
    })),
    knownRowValues: CUSTOMERS.flatMap((customer) => [
      customer.email,
      customer.fullName,
      customer.phone,
      customer.note,
    ]),
    regionCount: new Set(CUSTOMERS.map((customer) => customer.region)).size,
  };
}
