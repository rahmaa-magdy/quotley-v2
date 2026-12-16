import { WorkspaceScope, type Queryable } from '@quotely/db';

/**
 * The operator queries, reads tthe state of the system, processing and findings (only statistics)
 */

export async function pingDatabase(db: Queryable): Promise<void> {
  await db.query('SELECT 1');
}

/** Whether pg-boss has created its schema yet. */
export async function queueSchemaPresent(db: Queryable, schema: string): Promise<boolean> {
  const row = await db.query<{ present: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS present',
    [`${schema}.job`],
  );
  return row.rows[0]?.present ?? false;
}

export interface QueueDepthRow {
  state: string;
  count: string;
}

/** Jobs waiting, by state. The table is pg-boss's, so the schema is an identifier, not a value. */
export async function queueDepth(db: Queryable, schema: string): Promise<QueueDepthRow[]> {
  const rows = await db.query<QueueDepthRow>(
    `SELECT state, count(*)::text AS count FROM "${schema}".job GROUP BY state ORDER BY state`,
  );
  return rows.rows;
}

export interface ProcessingStatsRow {
  total: string;
  failed: string;
  latency_p95: string | null;
}

export async function processingStats(
  db: Queryable,
  workspaceId: string,
): Promise<ProcessingStatsRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<ProcessingStatsRow>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE state = 'failed')::text AS failed,
            percentile_disc(0.95) WITHIN GROUP (
              ORDER BY extract(epoch FROM (ended_at - opened_at))
            )::text AS latency_p95
       FROM processing_run
      WHERE workspace_id = $ws AND opened_at > now() - interval '24 hours'`,
  );
  return rows[0] ?? { total: '0', failed: '0', latency_p95: null };
}

/** The weekly review's two counts. */
export async function reviewCounts(
  db: Queryable,
  workspaceId: string,
): Promise<{ failed_jobs: number; oldest_failed_job_at: Date | null; unresolved_findings: number }> {
  const scope = new WorkspaceScope(db, workspaceId);
  const failed = await scope.select<{ count: string; oldest: Date | null }>(
    `SELECT count(*)::text AS count, min(opened_at) AS oldest
       FROM processing_run
      WHERE workspace_id = $ws AND state = 'failed'
        AND opened_at > now() - interval '7 days'`,
  );
  const findings = await scope.select<{ count: string }>(
    `SELECT count(*)::text AS count FROM finding
      WHERE workspace_id = $ws AND review_state IN ('open', 'acknowledged')`,
  );
  return {
    failed_jobs: Number(failed[0]?.count ?? '0'),
    oldest_failed_job_at: failed[0]?.oldest ?? null,
    unresolved_findings: Number(findings[0]?.count ?? '0'),
  };
}
