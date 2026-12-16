import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
async function main(): Promise<void> {
  let config;

  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const app = await buildApp({ config: { ...config, WORKER_ENABLED: true } });

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    app.log.info({ signal }, 'worker_shutting_down');
    await app.close();
    process.exit(0);
  };

  process.once('SIGINT', (signal) => void shutdown(signal));
  process.once('SIGTERM', (signal) => void shutdown(signal));

  try {
    await app.listen({ port: config.WORKER_PORT, host: '0.0.0.0' });
    app.log.info({ port: config.WORKER_PORT }, 'worker_started');
  } catch (error) {
    app.log.error({ err: error }, 'worker_listen_failed');
    process.exit(1);
  }
}

void main();
