/** A complete, valid environment for tests. Nothing here is a real secret. */
export function validEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PORT: '3000',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://quotely:quotely@localhost:5432/quotely',
    PGBOSS_SCHEMA: 'pgboss',
    STORAGE_ENDPOINT: 'http://localhost:9000',
    STORAGE_REGION: 'us-east-1',
    STORAGE_BUCKET: 'quotely-documents',
    STORAGE_ACCESS_KEY: 'quotely',
    STORAGE_SECRET_KEY: 'quotely-secret',
    STORAGE_FORCE_PATH_STYLE: 'true',
    QDRANT_URL: 'http://localhost:6333',
    JWT_SECRET: 'test-secret-that-is-long-enough-to-pass',
    JWT_ACCESS_TTL: '15m',
    JWT_REFRESH_TTL: '7d',
    AI_SERVICE_URL: 'http://localhost:8000',
    SEARCH_SERVICE_URL: 'http://localhost:8001',
    AI_SERVICE_MODE: 'stub',
    WORKER_ENABLED: 'false',
    // The rate limit is exercised by its own test; the rest of the suite is not
    // meant to trip over it.
    RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  };
}
