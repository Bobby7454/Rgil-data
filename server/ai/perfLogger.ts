/**
 * Structured Per-Stage Performance Telemetry for the RGIL Local AI Engine
 *
 * Tracks high-resolution sub-millisecond timings across every pipeline stage
 * with a unique request ID, cache hit flags, retry reasons, and Ollama outcome
 * classification — without exposing any PII or sensitive database content in logs.
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

export type AiPerfStageName =
  | 'preprocess'
  | 'context'
  | 'schema'
  | 'ollamaHealth'
  | 'planning'
  | 'toolExecution'
  | 'sql'
  | 'validation'
  | 'retry'
  | 'documentExtraction'
  | 'rag'
  | 'responseGen';

export type OllamaOutcomeStatus =
  | 'online'
  | 'ollama_offline'
  | 'model_unavailable'
  | 'inference_timeout'
  | 'skipped';

export interface AiPerfSummary {
  requestId: string;
  totalMs: number;
  fastPath: string | null;
  mode: string;
  engine: string;
  llmCalls: number;
  ollamaStatus: OllamaOutcomeStatus;
  stages: Partial<Record<AiPerfStageName, number>>;
  cacheHits: Record<string, boolean>;
  retryCount: number;
  retryReasons: string[];
}

function roundMs(val: number): number {
  return Math.round(val * 100) / 100;
}

export class PerformanceTracker {
  public readonly requestId: string;
  private readonly startedAt: number;
  private readonly activeStarts = new Map<AiPerfStageName, number>();
  private readonly stages: Partial<Record<AiPerfStageName, number>> = {};
  private readonly cacheHits: Record<string, boolean> = {};
  private readonly retryReasons: string[] = [];
  private retryCount = 0;
  private fastPath: string | null = null;
  private llmCalls = 0;
  private ollamaStatus: OllamaOutcomeStatus = 'skipped';

  constructor(requestId?: string) {
    this.requestId = requestId || `req_${crypto.randomBytes(6).toString('hex')}`;
    this.startedAt = performance.now();
  }

  public start(stage: AiPerfStageName): void {
    this.activeStarts.set(stage, performance.now());
  }

  public end(stage: AiPerfStageName): number {
    const t0 = this.activeStarts.get(stage);
    if (t0 === undefined) return 0;
    this.activeStarts.delete(stage);
    const elapsed = performance.now() - t0;
    this.stages[stage] = roundMs((this.stages[stage] || 0) + elapsed);
    return elapsed;
  }

  public addStageMs(stage: AiPerfStageName, elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return;
    this.stages[stage] = roundMs((this.stages[stage] || 0) + elapsedMs);
  }

  public markCache(name: string, hit: boolean): void {
    this.cacheHits[name] = hit;
  }

  public markFastPath(label: string): void {
    this.fastPath = label;
  }

  public recordRetry(reason: string): void {
    this.retryCount++;
    if (reason && this.retryReasons.length < 5) {
      this.retryReasons.push(reason.slice(0, 160));
    }
  }

  public recordLlmCall(count = 1): void {
    this.llmCalls += count;
  }

  public setOllamaStatus(status: OllamaOutcomeStatus): void {
    this.ollamaStatus = status;
  }

  public finish(meta: { mode: string; engine: string; log?: boolean }): AiPerfSummary {
    const totalMs = roundMs(performance.now() - this.startedAt);
    const summary: AiPerfSummary = {
      requestId: this.requestId,
      totalMs,
      fastPath: this.fastPath,
      mode: meta.mode,
      engine: meta.engine,
      llmCalls: this.llmCalls,
      ollamaStatus: this.ollamaStatus,
      stages: { ...this.stages },
      cacheHits: { ...this.cacheHits },
      retryCount: this.retryCount,
      retryReasons: [...this.retryReasons],
    };

    if (meta.log !== false && process.env.RGIL_AI_PERF_SILENT !== '1') {
      console.info(`[RGIL-AI-PERF] ${JSON.stringify(summary)}`);
    }

    return summary;
  }
}
