import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { validEnv } from './env.js';

describe('config loader', () => {
  it('parses a complete environment', () => {
    const config = loadConfig(validEnv());
    expect(config.PORT).toBe(3000);
    expect(config.PGBOSS_SCHEMA).toBe('pgboss');
    expect(config.STORAGE_FORCE_PATH_STYLE).toBe(true);
    expect(config.isProduction).toBe(false);
  });

  it('names the missing variable and refuses to start', () => {
    const env = validEnv();
    delete env.DATABASE_URL;

    let thrown: unknown;
    try {
      loadConfig(env);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigError);
    const error = thrown as ConfigError;
    expect(error.problems).toContain('DATABASE_URL is required and was not set');
    expect(error.message).toContain('DATABASE_URL');
    // The message names the key, never a value from the environment.
    expect(error.message).not.toContain('quotely-secret');
  });

  it('names every missing variable at once', () => {
    const env = validEnv();
    delete env.JWT_SECRET;
    delete env.QDRANT_URL;

    expect(() => loadConfig(env)).toThrowError(/JWT_SECRET/);
    try {
      loadConfig(env);
    } catch (error) {
      const problems = (error as ConfigError).problems.join('\n');
      expect(problems).toContain('JWT_SECRET is required');
      expect(problems).toContain('QDRANT_URL is required');
    }
  });

  it('rejects a token lifetime that is not a duration', () => {
    expect(() => loadConfig(validEnv({ JWT_ACCESS_TTL: '15 minutes' }))).toThrowError(
      /JWT_ACCESS_TTL/,
    );
  });

  it('rejects a JWT secret that is too short', () => {
    expect(() => loadConfig(validEnv({ JWT_SECRET: 'short' }))).toThrowError(/JWT_SECRET/);
  });

  it('rejects a database URL that is empty', () => {
    expect(() => loadConfig(validEnv({ DATABASE_URL: '' }))).toThrowError(/DATABASE_URL/);
  });
});
