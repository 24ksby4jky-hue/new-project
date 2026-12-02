import { Counter, Histogram, Registry } from 'prom-client';

export interface RiskMetrics {
  registry: Registry;
  ingestTotal: Counter<'action' | 'level' | 'type'>;
  ingestDuration: Histogram<'status'>;
  ingestDegraded: Counter<'mode'>;
}

export function createRiskMetrics(): RiskMetrics {
  const registry = new Registry();

  const ingestTotal = new Counter({
    name: 'risk_ingest_events_total',
    help: 'Total number of risk events processed',
    labelNames: ['action', 'level', 'type'] as const,
    registers: [registry]
  });

  const ingestDuration = new Histogram({
    name: 'risk_ingest_duration_seconds',
    help: 'Latency of risk event ingestion in seconds',
    labelNames: ['status'] as const,
    buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
    registers: [registry]
  });

  const ingestDegraded = new Counter({
    name: 'risk_ingest_degraded_total',
    help: 'Total number of risk events served via fail-open/fail-closed degradation',
    labelNames: ['mode'] as const,
    registers: [registry]
  });

  return { registry, ingestTotal, ingestDuration, ingestDegraded };
}
