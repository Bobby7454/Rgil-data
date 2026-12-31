import type { Request, Response } from 'express';
import type { ExamFeePushDiagnostics } from '../src/types/academic.ts';

export type ExamLiveEventType =
  | 'fee_push'
  | 'fee_review'
  | 'fee_allocation'
  | 'fee_reconcile'
  | 'ack_updated'
  | 'ack_issued'
  | 'ack_voided'
  | 'allocation_changed'
  | 'reconcile_applied'
  | 'reconcile_undone'
  | 'fee_deleted'
  | 'fee_restored';

export interface ExamLiveEvent {
  seq: number;
  type: ExamLiveEventType;
  notificationId?: string;
  studentIds?: string[];
  feeIds?: string[];
  count?: number;
  timestamp: string;
}

const sseClients = new Set<Response>();
let liveEventSeq = 0;

interface PushTimingSample {
  durationMs: number;
  itemCount: number;
  at: string;
}

const MAX_TIMING_SAMPLES = 100;
const pushTimingSamples: PushTimingSample[] = [];

export function recordExamFeePushTiming(params: {
  durationMs: number;
  itemCount: number;
  at?: string;
}): void {
  const durationMs = Number(Math.max(0, params.durationMs).toFixed(2));
  const itemCount = Math.max(0, Math.round(params.itemCount));
  const at = params.at || new Date().toISOString();
  pushTimingSamples.push({ durationMs, itemCount, at });
  if (pushTimingSamples.length > MAX_TIMING_SAMPLES) {
    pushTimingSamples.shift();
  }
}

export function getExamFeePushDiagnostics(): ExamFeePushDiagnostics {
  if (pushTimingSamples.length === 0) {
    return {
      lastPushMs: null,
      avgPushMs: null,
      p95PushMs: null,
      sampleCount: 0,
      lastPushAt: null,
      lastPushItems: 0,
    };
  }
  const latest = pushTimingSamples[pushTimingSamples.length - 1];
  const durations = pushTimingSamples.map((s) => s.durationMs).sort((a, b) => a - b);
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * 0.95) - 1));
  return {
    lastPushMs: latest.durationMs,
    avgPushMs: Number((sum / durations.length).toFixed(2)),
    p95PushMs: durations[p95Idx],
    sampleCount: durations.length,
    lastPushAt: latest.at,
    lastPushItems: latest.itemCount,
  };
}

export function getExamLiveEventSeq(): number {
  return liveEventSeq;
}

export function getExamLiveClientCount(): number {
  return sseClients.size;
}

export function publishExamLiveEvent(input: {
  type: ExamLiveEventType;
  notificationId?: string;
  studentIds?: string[];
  feeIds?: string[];
  count?: number;
  timestamp?: string;
}): ExamLiveEvent {
  // Zero-PII payload: strictly opaque IDs, type, counts, and timestamp
  liveEventSeq += 1;
  const event: ExamLiveEvent = {
    seq: liveEventSeq,
    type: input.type,
    ...(input.notificationId ? { notificationId: String(input.notificationId).slice(0, 100) } : {}),
    ...(Array.isArray(input.studentIds) && input.studentIds.length > 0
      ? {
          studentIds: Array.from(
            new Set(input.studentIds.map((s) => String(s || '').trim()).filter(Boolean)),
          ).slice(0, 50),
        }
      : {}),
    ...(Array.isArray(input.feeIds) && input.feeIds.length > 0
      ? {
          feeIds: Array.from(
            new Set(input.feeIds.map((f) => String(f || '').trim()).filter(Boolean)),
          ).slice(0, 50),
        }
      : {}),
    ...(typeof input.count === 'number' ? { count: input.count } : {}),
    timestamp: input.timestamp || new Date().toISOString(),
  };

  if (sseClients.size === 0) return event;
  const wire = `event: exam_update\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of Array.from(sseClients)) {
    try {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      client.write(wire);
    } catch {
      sseClients.delete(client);
    }
  }
  return event;
}

export function subscribeExamLiveEvents(res: Response): () => void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  sseClients.add(res);
  const initialPayload = {
    ok: true,
    seq: liveEventSeq,
    timestamp: new Date().toISOString(),
  };
  try {
    res.write(`retry: 3000\nevent: connected\ndata: ${JSON.stringify(initialPayload)}\n\n`);
  } catch {
    sseClients.delete(res);
  }

  const heartbeat = setInterval(() => {
    try {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 25_000);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    sseClients.delete(res);
  };

  res.on('close', cleanup);
  res.on('error', cleanup);
  return cleanup;
}

export function applyFeeCounterCors(req: Request, res: Response): void {
  const origin = String(req.headers.origin || '').trim();
  if (
    origin &&
    (/^https:\/\/(www\.)?rgil\.in$/i.test(origin) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin))
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  }
}
