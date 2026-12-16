
/**
Smoke Test Script
 */

import { readFileSync } from 'node:fs';
import { Client } from 'pg';

const env = { ...loadDotEnv(), ...process.env };
const only = (env.SMOKE_ONLY ?? '').split(',').map((value) => value.trim()).filter(Boolean);

function loadDotEnv() {
  try {
    const text = readFileSync(new URL('../../.env', import.meta.url), 'utf8');
    const parsed = {};
    for (const line of text.split('\n')) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (match && !line.trim().startsWith('#')) {
        parsed[match[1]] = match[2].replace(/^["']|["']$/g, '');
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

function required(name) {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function checkStorage() {
  const { Client: MinioClient } = await import('minio');
  const endpoint = new URL(required('STORAGE_ENDPOINT'));
  const bucket = required('STORAGE_BUCKET');

  const client = new MinioClient({
    endPoint: endpoint.hostname,
    port: Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 9000)),
    useSSL: endpoint.protocol === 'https:',
    accessKey: required('STORAGE_ACCESS_KEY'),
    secretKey: required('STORAGE_SECRET_KEY'),
  });

  if (!(await client.bucketExists(bucket))) {
    await client.makeBucket(bucket);
  }

  const body = Buffer.from(`quotely smoke ${new Date().toISOString()}`);
  await client.putObject(bucket, 'smoke/hello.txt', body, body.length);

  const stream = await client.getObject(bucket, 'smoke/hello.txt');
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const roundTrip = Buffer.concat(chunks).toString('utf8');

  if (roundTrip !== body.toString('utf8')) {
    throw new Error('storage round trip returned different bytes');
  }

  return `put and get of ${body.length} bytes in bucket ${bucket}`;
}

async function checkQueue() {
  const { default: PgBoss } = await import('pg-boss');
  const schema = env.PGBOSS_SCHEMA ?? 'pgboss';
  const queue = 'quotely-smoke';

  const boss = new PgBoss({ connectionString: required('DATABASE_URL'), schema });
  boss.on('error', (error) => console.error('pg-boss:', error.message));
  await boss.start();

  try {
    try {
      await boss.createQueue(queue);
    } catch {
      // Older pg-boss creates the queue on first send.
    }
    await boss.send(queue, { hello: 'quotely', at: new Date().toISOString() });
  } finally {
    await boss.stop({ graceful: false });
  }

  const client = new Client({ connectionString: required('DATABASE_URL') });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT count(*)::int AS count FROM ${schema}.job WHERE name = $1`,
      [queue],
    );
    const count = rows[0]?.count ?? 0;
    if (count < 1) throw new Error('no job row landed in the pg-boss job table');
    return `${count} job row in ${schema}.job`;
  } finally {
    await client.end();
  }
}

async function checkQdrant() {
  const base = required('QDRANT_URL').replace(/\/$/, '');
  const collection = 'quotely_smoke';
  const pointId = '00000000-0000-4000-8000-0000000009aa';
  const vector = [0.1, 0.2, 0.3, 0.4];

  const created = await fetch(`${base}/collections/${collection}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vectors: { size: vector.length, distance: 'Cosine' } }),
  });
  if (!created.ok && created.status !== 409) {
    throw new Error(`creating the collection failed: ${created.status} ${await created.text()}`);
  }

  const upserted = await fetch(`${base}/collections/${collection}/points?wait=true`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      points: [{ id: pointId, vector, payload: { smoke: true, workspace_id: 'seed' } }],
    }),
  });
  if (!upserted.ok) {
    throw new Error(`upsert failed: ${upserted.status} ${await upserted.text()}`);
  }

  let search = await fetch(`${base}/collections/${collection}/points/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: vector, limit: 1, with_payload: true }),
  });
  if (search.status === 404) {
    // Qdrant before 1.10 answered on /points/search.
    search = await fetch(`${base}/collections/${collection}/points/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vector, limit: 1, with_payload: true }),
    });
  }
  if (!search.ok) {
    throw new Error(`query failed: ${search.status} ${await search.text()}`);
  }

  const payload = await search.json();
  const hits = payload.result?.points ?? payload.result ?? [];
  if (!Array.isArray(hits) || hits.length === 0) {
    throw new Error('the query returned no points');
  }

  return `upsert and query of one point in ${collection}`;
}

const checks = [
  { name: 'storage', run: checkStorage },
  { name: 'queue', run: checkQueue },
  { name: 'qdrant', run: checkQdrant },
];

let failed = 0;
for (const check of checks) {
  if (only.length > 0 && !only.includes(check.name)) continue;
  try {
    const detail = await check.run();
    console.log(`PASS  ${check.name.padEnd(8)} ${detail}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${check.name.padEnd(8)} ${error instanceof Error ? error.message : error}`);
  }
}

process.exit(failed === 0 ? 0 : 1);
