import type { AppConfig } from '../../config.js';
import { createHttpAiClient } from './http.js';
import { createStubAiClient } from './stub.js';
import type { AiServiceClient } from './types.js';

export function createAiClient(config: AppConfig): AiServiceClient {
  if (config.AI_SERVICE_MODE === 'http') {
    return createHttpAiClient(config.AI_SERVICE_URL, config.AI_SERVICE_TIMEOUT_MS);
  }
  return createStubAiClient();
}
export type { AiServiceClient } from './types.js';
export { createStubAiClient } from './stub.js';
