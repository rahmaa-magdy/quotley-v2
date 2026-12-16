export * from './constants.js';
export * from './types.js';
export * from './tenant.js';
export * from './migrate.js';
export * from './seed.js';

import { Pool, types, type PoolConfig } from 'pg';

types.setTypeParser(1082, (value: string) => value);

export function createPool(connectionString: string, overrides: PoolConfig = {}): Pool {
  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    ...overrides,
  });
}
