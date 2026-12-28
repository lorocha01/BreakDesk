-- Fase 2: qualidade da conexão por sessão, informada pelo viewer (getStats do WebRTC).
ALTER TABLE sessions
  ADD COLUMN route           text CHECK (route IN ('p2p','relay')),
  ADD COLUMN relay_protocol  text CHECK (relay_protocol IN ('udp','tcp','tls')),
  ADD COLUMN rtt_avg_ms      integer,
  ADD COLUMN rtt_max_ms      integer,
  ADD COLUMN loss_avg_pct    real,
  ADD COLUMN jitter_avg_ms   integer,
  ADD COLUMN bytes_received  bigint,
  ADD COLUMN metric_samples  integer NOT NULL DEFAULT 0;
