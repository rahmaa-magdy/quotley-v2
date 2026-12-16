import type { FastifyInstance } from 'fastify';
import {
  ALERT_THRESHOLDS,
  http5xxRate,
  requestCounts,
  searchP95Seconds,
} from '../lib/metrics.js';
import { processingStats, queueDepth } from '../repositories/ops.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';

/**
 metric to check performance and error and delay rates and send alerts with it
 */
export async function metricRoutes(app: FastifyInstance): Promise<void> {
  app.get('/metrics', { preHandler: [authenticate, workspaceContext] }, async (request, reply) => {
    requirePermission(request, 'workspace.manage');
    const workspaceId = request.auth?.workspaceId as string;
    const schema = app.config.PGBOSS_SCHEMA;

    const queue = { rows: await queueDepth(app.db, schema) };
    const row = await processingStats(app.db, workspaceId);
    const total = Number(row?.total ?? '0');
    const failed = Number(row?.failed ?? '0');
    const counts = requestCounts();

    const lines: string[] = [];
    const metric = (name: string, type: string, help: string, samples: string[]) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
    };

    metric(
      'quotely_queue_depth',
      'gauge',
      'Jobs in the pg-boss queue by state.',
      queue.rows.map((entry) => `quotely_queue_depth{state="${entry.state}"} ${entry.count}`),
    );
    metric('quotely_job_failure_rate_24h', 'gauge', 'Failed processing runs over the last 24 hours.', [
      `quotely_job_failure_rate_24h ${total === 0 ? 0 : Number((failed / total).toFixed(4))}`,
    ]);
    metric(
      'quotely_processing_latency_p95_seconds_24h',
      'gauge',
      'p95 of processing run duration over the last 24 hours.',
      [`quotely_processing_latency_p95_seconds_24h ${Number(row?.latency_p95 ?? '0')}`],
    );
    metric('quotely_search_p95_seconds', 'gauge', 'p95 of search request duration, this process.', [
      `quotely_search_p95_seconds ${searchP95Seconds()}`,
    ]);
    metric('quotely_http_requests_total', 'counter', 'Requests handled by this process.', [
      `quotely_http_requests_total ${counts.requests}`,
    ]);
    metric('quotely_http_5xx_total', 'counter', 'Responses with a 5xx status, this process.', [
      `quotely_http_5xx_total ${counts.responses5xx}`,
    ]);
    metric('quotely_http_5xx_rate', 'gauge', 'Share of responses that were 5xx, this process.', [
      `quotely_http_5xx_rate ${http5xxRate()}`,
    ]);

    return reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').send(`${lines.join('\n')}\n`);
  });

  app.get(
    '/metrics/thresholds',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'workspace.manage');
      return { thresholds: ALERT_THRESHOLDS };
    },
  );
}
