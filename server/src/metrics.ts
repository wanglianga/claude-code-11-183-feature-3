import type { Request, Response, NextFunction } from 'express';
import { pool } from './db';

export interface MetricEvent {
  ts: number;
  method: string;
  route: string;
  status: number;
  reqBytes: number;
  resBytes: number;
  durationMs: number;
  userId: number | null;
  stage: string | null;
}

const RING_MAX = 2000;
const ring: MetricEvent[] = [];

function pushEvent(ev: MetricEvent): void {
  ring.push(ev);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  // 异步落库，失败不影响请求。
  pool
    .query(
      `INSERT INTO request_metrics (method, route, status, req_bytes, res_bytes, duration_ms, user_id, stage)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ev.method, ev.route, ev.status, ev.reqBytes, ev.resBytes, ev.durationMs, ev.userId, ev.stage],
    )
    .catch(() => undefined);
}

/** 记录每个请求的响应体字节数（优先 Content-Length）与阶段标记 X-Stage。 */
export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = process.hrtime.bigint();
  const reqBytes = Number(req.headers['content-length'] || 0);
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    const headerLen = res.getHeader('content-length');
    const resBytes = headerLen != null ? Number(headerLen) : 0;
    const stageHeader = req.headers['x-stage'];
    pushEvent({
      ts: Date.now(),
      method: req.method,
      route: req.path,
      status: res.statusCode,
      reqBytes,
      resBytes,
      durationMs: Math.round(durationMs),
      userId: (req as unknown as { user?: { id: number } }).user?.id ?? null,
      stage: typeof stageHeader === 'string' ? stageHeader : null,
    });
  });
  next();
}

export function recentMetrics(limit = 500): MetricEvent[] {
  return ring.slice(-limit).reverse();
}

interface AggRow {
  key: string;
  requests: number;
  bytes: string;
  errors: number;
  avgMs: string;
}

export function aggregateByStage(): Array<{ stage: string; requests: number; resBytes: number; errorCount: number; avgMs: number }> {
  const map = new Map<string, { requests: number; resBytes: number; errors: number; msSum: number }>();
  for (const ev of ring) {
    const key = ev.stage || 'un tagged';
    const cur = map.get(key) ?? { requests: 0, resBytes: 0, errors: 0, msSum: 0 };
    cur.requests += 1;
    cur.resBytes += ev.resBytes;
    cur.msSum += ev.durationMs;
    if (ev.status >= 400) cur.errors += 1;
    map.set(key, cur);
  }
  return [...map.entries()].map(([stage, v]) => ({
    stage,
    requests: v.requests,
    resBytes: v.resBytes,
    errorCount: v.errors,
    avgMs: Math.round(v.msSum / v.requests),
  }));
}

export function aggregateByRoute(): AggRow[] {
  const map = new Map<string, { requests: number; bytes: number; errors: number; msSum: number }>();
  for (const ev of ring) {
    const key = `${ev.method} ${ev.route}`;
    const cur = map.get(key) ?? { requests: 0, bytes: 0, errors: 0, msSum: 0 };
    cur.requests += 1;
    cur.bytes += ev.resBytes;
    cur.msSum += ev.durationMs;
    if (ev.status >= 400) cur.errors += 1;
    map.set(key, cur);
  }
  return [...map.entries()]
    .map(([key, v]) => ({
      key,
      requests: v.requests,
      bytes: String(v.bytes),
      errors: v.errors,
      avgMs: String(Math.round(v.msSum / v.requests)),
    }))
    .sort((a, b) => Number(b.bytes) - Number(a.bytes));
}
