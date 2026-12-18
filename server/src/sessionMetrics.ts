// Métricas de qualidade por sessão (rota, latência, perda), informadas pelo viewer.
import { z } from 'zod';

export const MetricsSchema = z.object({
  route: z.enum(['p2p', 'relay']),
  relayProtocol: z.enum(['udp', 'tcp', 'tls']).nullable().optional(),
  rttMs: z.number().int().min(0).max(60_000).nullable().optional(),
  lossPct: z.number().min(0).max(100).nullable().optional(),
  jitterMs: z.number().int().min(0).max(60_000).nullable().optional(),
  bytesReceived: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});
export type Metrics = z.infer<typeof MetricsSchema>;

/** Acumulador em memória (vive com a sessão ativa no hub de sinalização). */
export interface MetricsAcc {
  route: 'p2p' | 'relay';
  relayProtocol: 'udp' | 'tcp' | 'tls' | null;
  rtt: { sum: number; n: number; max: number };
  loss: { sum: number; n: number };
  jitter: { sum: number; n: number };
  bytes: number | null;
  samples: number;
  lastAt: number;
}

/** Soma uma amostra. A rota é a mais recente (a sessão pode cair para relay no meio). */
export function accumulate(prev: MetricsAcc | undefined, m: Metrics, now: number): MetricsAcc {
  const a: MetricsAcc = prev ?? {
    route: m.route,
    relayProtocol: null,
    rtt: { sum: 0, n: 0, max: 0 },
    loss: { sum: 0, n: 0 },
    jitter: { sum: 0, n: 0 },
    bytes: null,
    samples: 0,
    lastAt: 0,
  };
  a.route = m.route;
  a.relayProtocol = m.route === 'relay' ? (m.relayProtocol ?? a.relayProtocol) : null;
  if (m.rttMs != null) {
    a.rtt.sum += m.rttMs;
    a.rtt.n++;
    a.rtt.max = Math.max(a.rtt.max, m.rttMs);
  }
  if (m.lossPct != null) {
    a.loss.sum += m.lossPct;
    a.loss.n++;
  }
  if (m.jitterMs != null) {
    a.jitter.sum += m.jitterMs;
    a.jitter.n++;
  }
  if (m.bytesReceived != null) a.bytes = Math.max(a.bytes ?? 0, m.bytesReceived);
  a.samples++;
  a.lastAt = now;
  return a;
}

export const UPDATE_METRICS_SQL = `UPDATE sessions SET route=$2, relay_protocol=$3, rtt_avg_ms=$4, rtt_max_ms=$5,
  loss_avg_pct=$6, jitter_avg_ms=$7, bytes_received=$8, metric_samples=$9 WHERE id=$1`;

export function metricsParams(sessionId: string, a: MetricsAcc): unknown[] {
  const avg = (x: { sum: number; n: number }) => (x.n ? x.sum / x.n : null);
  const r = (v: number | null) => (v == null ? null : Math.round(v));
  return [
    sessionId,
    a.route,
    a.relayProtocol,
    r(avg(a.rtt)),
    a.rtt.n ? a.rtt.max : null,
    avg(a.loss),
    r(avg(a.jitter)),
    a.bytes,
    a.samples,
  ];
}

export const METRIC_COLS = 'route, relay_protocol, rtt_avg_ms, rtt_max_ms, loss_avg_pct, jitter_avg_ms, bytes_received, metric_samples';

export interface MetricRow {
  route: string | null;
  relay_protocol: string | null;
  rtt_avg_ms: number | null;
  rtt_max_ms: number | null;
  loss_avg_pct: number | null;
  jitter_avg_ms: number | null;
  bytes_received: string | number | null;
  metric_samples: number;
}

/** Formato da API: `null` quando a sessão não teve amostras (ex.: recusada antes de conectar). */
export function publicMetrics(r: MetricRow) {
  if (!r.metric_samples) return null;
  return {
    route: r.route,
    relayProtocol: r.relay_protocol,
    rttAvgMs: r.rtt_avg_ms,
    rttMaxMs: r.rtt_max_ms,
    lossAvgPct: r.loss_avg_pct == null ? null : Math.round(r.loss_avg_pct * 100) / 100,
    jitterAvgMs: r.jitter_avg_ms,
    bytesReceived: r.bytes_received == null ? null : Number(r.bytes_received),
    samples: r.metric_samples,
  };
}
