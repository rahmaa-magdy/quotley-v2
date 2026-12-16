import { z } from 'zod';

const duration = z
  .string()
  .regex(/^\d+[smhd]$/, 'must be a duration like 900s, 15m, 12h or 7d');

const httpUrl = z
  .string()
  .refine((value) => /^https?:\/\/\S+$/.test(value), 'must be an http(s) URL');

const booleanish = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  WORKER_PORT: z.coerce.number().int().positive().max(65535).default(3001),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  DATABASE_URL: z.string().min(1),
  PGBOSS_SCHEMA: z
    .string()
    .regex(/^[a-z_][a-z0-9_]*$/, 'must be a lowercase Postgres schema name')
    .default('pgboss'),

  STORAGE_ENDPOINT: httpUrl,
  STORAGE_REGION: z.string().min(1).default('us-east-1'),
  STORAGE_BUCKET: z.string().min(1),
  STORAGE_ACCESS_KEY: z.string().min(1),
  STORAGE_SECRET_KEY: z.string().min(1),
  STORAGE_FORCE_PATH_STYLE: booleanish.default('true'),
  STORAGE_MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(1_073_741_824)
    .default(52_428_800),

  QDRANT_URL: httpUrl,
  QDRANT_COLLECTION: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be a collection name')
    .default('quotely_anchors'),
  QDRANT_VECTOR_SIZE: z.coerce.number().int().positive().max(4096).default(8),

  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_ACCESS_TTL: duration,
  JWT_REFRESH_TTL: duration,

  AI_SERVICE_URL: httpUrl,
  AI_SERVICE_MODE: z.enum(['stub', 'http']).default('stub'),
  AI_SERVICE_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).default(30_000),
  WORKER_ENABLED: booleanish.default('true'),
    SEARCH_SERVICE_URL: httpUrl,

  RATE_LIMIT_ENABLED: booleanish.default('true'),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().max(3600).default(60),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().max(100_000).default(20),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().max(1_000_000).default(600),
  DOWNLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(60),
  SEARCH_SERVICE_MODE: z.enum(['stub', 'http']).default('stub'),
  SEARCH_SERVICE_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).default(15_000),
});

export const ENV_KEYS = Object.keys(envSchema.shape) as (keyof z.infer<typeof envSchema>)[];

export type AppConfig = z.infer<typeof envSchema> & {
  isProduction: boolean;
};
export const ENV_CONTRACT: { name: keyof z.infer<typeof envSchema>; production: string }[] = [
  { name: 'NODE_ENV', production: 'production' },
  { name: 'PORT', production: 'the port the platform routes to' },
  { name: 'WORKER_PORT', production: 'the port the worker probes answer on' },
  { name: 'LOG_LEVEL', production: 'info' },
  { name: 'DATABASE_URL', production: 'the managed Postgres, with TLS' },
  { name: 'PGBOSS_SCHEMA', production: 'pgboss, created by the queue on first boot' },
  { name: 'STORAGE_ENDPOINT', production: 'the bucket endpoint' },
  { name: 'STORAGE_REGION', production: 'the bucket region' },
  { name: 'STORAGE_BUCKET', production: 'a private bucket' },
  { name: 'STORAGE_ACCESS_KEY', production: 'from the secret store' },
  { name: 'STORAGE_SECRET_KEY', production: 'from the secret store' },
  { name: 'STORAGE_FORCE_PATH_STYLE', production: 'false for a managed object store' },
  { name: 'STORAGE_MAX_UPLOAD_BYTES', production: 'the upload cap you want to pay for' },
  { name: 'QDRANT_URL', production: 'unused when SEARCH_SERVICE_MODE=http' },
  { name: 'QDRANT_COLLECTION', production: 'unused when SEARCH_SERVICE_MODE=http' },
  { name: 'QDRANT_VECTOR_SIZE', production: 'unused when SEARCH_SERVICE_MODE=http' },
  { name: 'JWT_SECRET', production: 'at least 32 random characters, from the secret store' },
  { name: 'JWT_ACCESS_TTL', production: 'short: 15m' },
  { name: 'JWT_REFRESH_TTL', production: 'at most 30d' },
  { name: 'AI_SERVICE_URL', production: 'https, the real AI service' },
  { name: 'AI_SERVICE_MODE', production: 'http' },
  { name: 'AI_SERVICE_TIMEOUT_MS', production: 'a value you are willing to wait' },
  { name: 'WORKER_ENABLED', production: 'true' },
  { name: 'SEARCH_SERVICE_URL', production: 'https, the real search service' },
  { name: 'SEARCH_SERVICE_MODE', production: 'http' },
  { name: 'SEARCH_SERVICE_TIMEOUT_MS', production: 'a value you are willing to wait' },
  { name: 'RATE_LIMIT_ENABLED', production: 'true' },
  { name: 'RATE_LIMIT_WINDOW_SECONDS', production: '60' },
  { name: 'RATE_LIMIT_AUTH_MAX', production: 'small enough to stop password guessing' },
  { name: 'RATE_LIMIT_MAX', production: 'sized to real traffic' },
  { name: 'DOWNLOAD_URL_TTL_SECONDS', production: 'short: 60' },
];

const PLACEHOLDER_SECRETS = [
  'replace-me-with-at-least-32-random-characters',
  'test-secret-that-is-long-enough-to-pass',
];

function productionProblems(config: z.infer<typeof envSchema>): string[] {
  const problems: string[] = [];

  if (config.AI_SERVICE_MODE !== 'http') {
    problems.push('AI_SERVICE_MODE must be http in production; the stub never runs there');
  }
  if (config.SEARCH_SERVICE_MODE !== 'http') {
    problems.push('SEARCH_SERVICE_MODE must be http in production; the local stand-in never runs there');
  }
  if (!config.AI_SERVICE_URL.startsWith('https://')) {
    problems.push('AI_SERVICE_URL must be https in production');
  }
  if (!config.SEARCH_SERVICE_URL.startsWith('https://')) {
    problems.push('SEARCH_SERVICE_URL must be https in production');
  }
  if (PLACEHOLDER_SECRETS.includes(config.JWT_SECRET)) {
    problems.push('JWT_SECRET is still the example value');
  }
  if (!config.RATE_LIMIT_ENABLED) {
    problems.push('RATE_LIMIT_ENABLED must be true in production');
  }
  if (!config.WORKER_ENABLED) {
    problems.push('WORKER_ENABLED must be true in production; the queue would never drain');
  }
  return problems;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(
      [
        'Invalid environment configuration. The API did not start.',
        ...problems.map((problem) => `  - ${problem}`),
      ].join('\n'),
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);

  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const key = issue.path.join('.') || '(root)';
      const received = (issue as { received?: unknown }).received;
      if (issue.code === 'invalid_type' && received === 'undefined') {
        return `${key} is required and was not set`;
      }
      return `${key}: ${issue.message}`;
    });

    throw new ConfigError(problems);
  }

  if (parsed.data.NODE_ENV === 'production') {
    const problems = productionProblems(parsed.data);
    if (problems.length > 0) {
      throw new ConfigError([
        'This configuration is not safe for production, so the API did not start.',
        ...problems.map((problem) => `  - ${problem}`),
      ]);
    }
  }

  return {
    ...parsed.data,
    isProduction: parsed.data.NODE_ENV === 'production',
  };
}
