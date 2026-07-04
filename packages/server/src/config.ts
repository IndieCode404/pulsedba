import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * PulseDBA configuration. Local-first by design:
 * - HOST is hard-coded to loopback. Overriding requires an explicit env var
 *   AND a warning is logged; there is no config-file way to expose the app.
 * - All state lives under ~/.pulsedba (or PULSEDBA_HOME).
 */
export const HOME = process.env.PULSEDBA_HOME ?? join(homedir(), '.pulsedba');
export const HOST = process.env.PULSEDBA_BIND ?? '127.0.0.1';
export const PORT = Number(process.env.PULSEDBA_PORT ?? 7654);
export const DB_PATH = process.env.PULSEDBA_DB ?? join(HOME, 'pulsedba.sqlite');
export const MASTER_KEY_PATH = join(HOME, 'master.key');

/** Default polling interval per data source (seconds). */
export const DEFAULT_INTERVAL_SEC = 60;
/** Raw metric retention (days) and hourly-rollup retention (days). */
export const RETENTION_RAW_DAYS = 30;
export const RETENTION_ROLLUP_DAYS = 365;
