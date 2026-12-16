import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, '..', 'migrations');

export interface MigrationFile {
  name: string;
  upPath: string;
  downPath: string;
  checksum: string;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
  applied_at: Date;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export async function listMigrations(): Promise<MigrationFile[]> {
  const entries = await readdir(MIGRATIONS_DIR);
  const upFiles = entries.filter((entry) => entry.endsWith('.up.sql')).sort();

  const migrations: MigrationFile[] = [];
  for (const upFile of upFiles) {
    const name = upFile.replace(/\.up\.sql$/, '');
    const downFile = `${name}.down.sql`;
    if (!entries.includes(downFile)) {
      throw new Error(`Migration ${name} has no ${downFile}. Every up needs a down.`);
    }
    const upPath = path.join(MIGRATIONS_DIR, upFile);
    const downPath = path.join(MIGRATIONS_DIR, downFile);
    migrations.push({
      name,
      upPath,
      downPath,
      checksum: sha256(await readFile(upPath, 'utf8')),
    });
  }

  return migrations;
}

export async function ensureMigrationsTable(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

export async function appliedMigrations(client: Client): Promise<AppliedMigration[]> {
  const { rows } = await client.query<AppliedMigration>(
    'SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name',
  );
  return rows;
}

export async function runUp(client: Client): Promise<string[]> {
  await ensureMigrationsTable(client);
  const applied = new Map((await appliedMigrations(client)).map((row) => [row.name, row]));
  const migrations = await listMigrations();
  const done: string[] = [];

  for (const migration of migrations) {
    const already = applied.get(migration.name);

    if (already) {
      if (already.checksum !== migration.checksum) {
        throw new Error(
          `Migration ${migration.name} changed after it was applied. ` +
            'Add a new migration instead of editing this one.',
        );
      }
      continue;
    }

    const sql = await readFile(migration.upPath, 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
        [migration.name, migration.checksum],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    done.push(migration.name);
  }

  return done;
}

export async function runDown(client: Client, steps = 1): Promise<string[]> {
  await ensureMigrationsTable(client);
  const applied = (await appliedMigrations(client)).slice().reverse();
  const migrations = new Map((await listMigrations()).map((file) => [file.name, file]));
  const reverted: string[] = [];

  for (const row of applied.slice(0, steps)) {
    const migration = migrations.get(row.name);
    if (!migration) {
      throw new Error(`Applied migration ${row.name} has no file on disk; cannot revert it.`);
    }

    const sql = await readFile(migration.downPath, 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('DELETE FROM schema_migrations WHERE name = $1', [migration.name]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    reverted.push(migration.name);
  }

  return reverted;
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'status';
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    console.error('DATABASE_URL is required and was not set');
    process.exit(1);
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    if (command === 'up') {
      const done = await runUp(client);
      console.log(done.length ? `applied: ${done.join(', ')}` : 'already up to date');
    } else if (command === 'down') {
      const steps = Number.parseInt(process.argv[3] ?? '1', 10);
      if (!Number.isInteger(steps) || steps < 1) {
        throw new Error('down takes a positive number of migrations, e.g. "down 1"');
      }
      const reverted = await runDown(client, steps);
      console.log(reverted.length ? `reverted: ${reverted.join(', ')}` : 'nothing to revert');
    } else if (command === 'status') {
      const applied = await appliedMigrations(client).catch(async () => {
        await ensureMigrationsTable(client);
        return [] as AppliedMigration[];
      });
      const migrations = await listMigrations();
      for (const migration of migrations) {
        const row = applied.find((entry) => entry.name === migration.name);
        console.log(`${row ? 'applied' : 'pending'}  ${migration.name}`);
      }
    } else {
      throw new Error(`Unknown command "${command}". Use up, down or status.`);
    }
  } finally {
    await client.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === `file://${path.resolve(process.argv[1])}`;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
