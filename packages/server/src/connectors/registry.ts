import type { Connector } from './types.js';
import { postgresConnector } from './postgres/index.js';
import { mssqlConnector } from './mssql/index.js';
import { oracleConnector } from './oracle/index.js';
import { db2Connector } from './db2/index.js';
import { redshiftConnector } from './redshift/index.js';
import { rdsConnector } from './rds/index.js';
import { auroraConnector } from './aurora/index.js';
import { couchbaseConnector } from './couchbase/index.js';

/**
 * Connector registry. Community connectors: add your module here.
 * See CONTRIBUTING.md → "Writing a connector".
 */
const connectors: Connector[] = [
  postgresConnector,
  mssqlConnector,
  oracleConnector,
  db2Connector,
  redshiftConnector,
  rdsConnector,
  auroraConnector,
  couchbaseConnector,
];

const byId = new Map(connectors.map((c) => [c.meta.id, c]));

export function listConnectors(): Connector[] {
  return connectors;
}

export function getConnector(id: string): Connector {
  const c = byId.get(id);
  if (!c) throw new Error(`Unknown connector: ${id}`);
  return c;
}
