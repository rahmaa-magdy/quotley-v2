import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { AppConfig } from '../config.js';
import type { ObjectStorage } from '../lib/storage.js';
import type { SearchServiceClient } from '../services/search/types.js';
import type { AiServiceClient } from '../services/ai/types.js';
import type { TokenService } from '../lib/tokens.js';
import type { AuthContext } from './auth.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    db: Pool;
    tokens: TokenService;
    storage: ObjectStorage;
    searchService: SearchServiceClient;
    ai: AiServiceClient;
    boss: PgBoss;
    routeTable: { method: string; url: string }[];
  }

  interface FastifyRequest {
    auth: AuthContext | null;
  }
}
