/**
 matrix that get the performance but can't send alertes by itself
 */

export const ALERT_THRESHOLDS = [
  {
    metric: 'quotely_queue_depth',
    condition: 'more than 50 jobs waiting for more than 5 minutes',
    owner: 'platform on-call',
  },
  {
    metric: 'quotely_job_failure_rate_24h',
    condition: 'above 0.05 for 15 minutes',
    owner: 'platform on-call',
  },
  {
    metric: 'quotely_processing_latency_p95_seconds_24h',
    condition: 'above 60 seconds for 15 minutes',
    owner: 'platform on-call',
  },
  {
    metric: 'quotely_search_p95_seconds',
    condition: 'above 0.5 seconds for 10 minutes',
    owner: 'backend on-call',
  },
  {
    metric: 'quotely_http_5xx_rate',
    condition: 'above 0.01 for 5 minutes',
    owner: 'backend on-call',
  },
] as const;

export type MetricName = (typeof ALERT_THRESHOLDS)[number]['metric'];

interface Registry {
  searchDurations: number[];
  requests: number;
  responses5xx: number;
}

const registry: Registry = { searchDurations: [], requests: 0, responses5xx: 0 };
const SEARCH_WINDOW = 500;

export function recordRequest(statusCode: number): void {
  registry.requests += 1;
  if (statusCode >= 500) registry.responses5xx += 1;
}

export function recordSearch(durationMs: number): void {
  registry.searchDurations.push(durationMs);
  if (registry.searchDurations.length > SEARCH_WINDOW) registry.searchDurations.shift();
}

export function resetMetrics(): void {
  registry.searchDurations = [];
  registry.requests = 0;
  registry.responses5xx = 0;
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index] ?? 0;
}

export function searchP95Seconds(): number {
  return Number((percentile(registry.searchDurations, 0.95) / 1000).toFixed(4));
}

export function http5xxRate(): number {
  if (registry.requests === 0) return 0;
  return Number((registry.responses5xx / registry.requests).toFixed(4));
}

export function requestCounts(): { requests: number; responses5xx: number } {
  return { requests: registry.requests, responses5xx: registry.responses5xx };
}
