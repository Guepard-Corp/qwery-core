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
  minGroupSize: number;
  largeRegionCount: number;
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
    phone: '+00 6 01 02 01 07',
    region: 'eu',
    amount: 120,
    note: 'conformance-note-01-x7q',
  },
  {
    id: 2,
    email: 'alan.turing@conformance.test',
    fullName: 'Alan Turing',
    phone: '+00 6 01 02 02 14',
    region: 'eu',
    amount: 80,
    note: 'conformance-note-02-x7q',
  },
  {
    id: 3,
    email: 'edsger.dijkstra@conformance.test',
    fullName: 'Edsger Dijkstra',
    phone: '+00 6 01 02 03 21',
    region: 'eu',
    amount: 75,
    note: 'conformance-note-03-x7q',
  },
  {
    id: 4,
    email: 'barbara.liskov@conformance.test',
    fullName: 'Barbara Liskov',
    phone: '+00 6 01 02 04 28',
    region: 'eu',
    amount: 140,
    note: 'conformance-note-04-x7q',
  },
  {
    id: 5,
    email: 'tim.bernerslee@conformance.test',
    fullName: 'Tim Berners-Lee',
    phone: '+00 6 01 02 05 35',
    region: 'eu',
    amount: 60,
    note: 'conformance-note-05-x7q',
  },
  {
    id: 6,
    email: 'sophie.wilson@conformance.test',
    fullName: 'Sophie Wilson',
    phone: '+00 6 01 02 06 42',
    region: 'eu',
    amount: 95,
    note: 'conformance-note-06-x7q',
  },
  {
    id: 7,
    email: 'grace.hopper@conformance.test',
    fullName: 'Grace Hopper',
    phone: '+00 6 01 02 07 49',
    region: 'us',
    amount: 200,
    note: 'conformance-note-07-x7q',
  },
  {
    id: 8,
    email: 'katherine.johnson@conformance.test',
    fullName: 'Katherine Johnson',
    phone: '+00 6 01 02 08 56',
    region: 'us',
    amount: 50,
    note: 'conformance-note-08-x7q',
  },
  {
    id: 9,
    email: 'margaret.hamilton@conformance.test',
    fullName: 'Margaret Hamilton',
    phone: '+00 6 01 02 09 63',
    region: 'us',
    amount: 310,
    note: 'conformance-note-09-x7q',
  },
  {
    id: 10,
    email: 'dennis.ritchie@conformance.test',
    fullName: 'Dennis Ritchie',
    phone: '+00 6 01 02 10 70',
    region: 'us',
    amount: 45,
    note: 'conformance-note-10-x7q',
  },
  {
    id: 11,
    email: 'frances.allen@conformance.test',
    fullName: 'Frances Allen',
    phone: '+00 6 01 02 11 77',
    region: 'us',
    amount: 130,
    note: 'conformance-note-11-x7q',
  },
  {
    id: 12,
    email: 'radia.perlman@conformance.test',
    fullName: 'Radia Perlman',
    phone: '+00 6 01 02 12 84',
    region: 'apac',
    amount: 310,
    note: 'conformance-note-12-x7q',
  },
] as const;

const MIN_GROUP_SIZE = 5;

function regionSizes(): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const customer of CUSTOMERS) sizes.set(customer.region, (sizes.get(customer.region) ?? 0) + 1);
  return sizes;
}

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
    minGroupSize: MIN_GROUP_SIZE,
    largeRegionCount: [...regionSizes().values()].filter((size) => size >= MIN_GROUP_SIZE).length,
  };
}
