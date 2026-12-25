/**
 * 100% Offline Local LLM Gateway (Ollama) + Deterministic Fallback Helpers
 *
 * Tuned for Windows CPU / low-VRAM machines running qwen3.5:4b locally:
 * - ONE constant context window (`OLLAMA_NUM_CTX`, default 4096) on EVERY call
 *   (warmup, planner, knowledge, document, notice, readmission) so Ollama NEVER
 *   reloads the model due to a `num_ctx` change.
 * - `OLLAMA_MAX_LOADED_MODELS` (default 1): when set to 1, `callOllamaEmbedSafe`
 *   checks `/api/ps` and skips embedding calls that would evict the loaded chat
 *   model (`qwen3.5:4b`), falling back to BM25-only retrieval cleanly.
 * - Serial request queue (max 1 in-flight Ollama request) prevents CPU thrashing.
 * - Circuit breaker: 2 consecutive timeouts open the breaker for 60 s so the
 *   assistant serves rules-only answers immediately, then auto-closes after 60 s.
 * - Explicit `think: false` for Qwen3 family + strips both `message.thinking`
 *   fields and `<think>...</think>` (including unclosed `<think>`) blocks.
 * - Exact error classification: `ollama_offline`, `model_unavailable`,
 *   `model_loading`, `inference_timeout`, `bad_json`. NEVER reports a timeout
 *   as "Ollama is offline".
 */

import crypto from 'node:crypto';
import {
  cleanRegNoDigits,
  normalizeReadmissionRow,
  parseAcademicYear,
  parseSemesterNumber,
  type NormalizedReadmissionEntry,
  type ParsedReadmissionOrder,
  type RawReadmissionRowInput,
} from '../src/utils/readmission.ts';
import {
  resolveBatchAgainstDb,
  type AiLearningMemoryRecord,
  type FullDatabaseProfile,
  type GroupByDimension,
  type QueryIntent,
  type UniversalQueryExecutionResult,
  type UniversalStudentFilter,
} from './localAiAnalytics.ts';
import type { WebKnowledgeRecord } from './webKnowledgeEngine.ts';

export type OllamaErrorKind =
  | 'ollama_offline'
  | 'model_unavailable'
  | 'model_loading'
  | 'inference_timeout'
  | 'bad_json'
  | null;

export type OllamaTaskKind =
  | 'planner'
  | 'knowledge'
  | 'document'
  | 'summary'
  | 'notice'
  | 'readmission'
  | 'warmup'
  | 'chat';

export interface LocalLlmConfig {
  baseUrl: string;
  defaultModel: string;
  activeModel: string;
  timeoutMs: number;
  keepAlive: string;
  numCtx: number;
  maxLoadedModels: number;
}

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number;
  parameterSize: string;
  quantization: string;
  modifiedAt: string;
}

export interface LocalLlmStatus {
  online: boolean;
  baseUrl: string;
  configuredModel: string;
  activeModel: string;
  modelInstalled: boolean;
  modelLoaded?: boolean;
  loadedModels?: string[];
  circuitOpen?: boolean;
  installedModels: OllamaModelInfo[];
  recommendedModels: Array<{
    name: string;
    sizeLabel: string;
    note: string;
  }>;
  error: string | null;
  errorKind?: OllamaErrorKind;
  cached?: boolean;
  keepAlive?: string;
}

export interface StructuredStudentFilter {
  course?: 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)' | null;
  batch?: string | null;
  gender?: 'Male' | 'Female' | 'Other' | null;
  status?: 'Provisional' | 'Final' | 'Arrears' | 'Discontinued' | null;
  scholarship?: 'Yes' | 'No' | null;
  admissionCategory?: string | null;
  caste?: string | null;
  specialCategory?: string | null;
  studentClass?: 'Distinction' | 'First Class' | 'Second Class' | 'Pass' | 'Fail' | null;
  minCgpa?: number | null;
  maxCgpa?: number | null;
  minArrears?: number | null;
  maxArrears?: number | null;
  searchText?: string | null;
  sortBy?: 'cgpa_desc' | 'cgpa_asc' | 'arrears_desc' | 'regNo_asc' | 'name_asc' | null;
  limit?: number;
}

export interface AggregateSnapshot {
  scopeLabel: string;
  totalStudents: number;
  activeStudents: number;
  discontinuedStudents: number;
  femaleCount: number;
  maleCount: number;
  scholarshipYesCount: number;
  allClearCount: number;
  withArrearsCount: number;
  avgCgpa: number;
  distinctionCount: number;
  firstClassCount: number;
  secondClassCount: number;
  passClassCount: number;
  totalPapers: number;
  paperPassPct: number;
  avgExamTurnaroundDays: number | null;
  pendingExamResultsCount: number;
  courseBreakdown: Array<{ course: string; count: number; avgCgpa: number; arrears: number }>;
  batchBreakdown: Array<{ course: string; batch: string; count: number; avgCgpa: number }>;
}

export interface OllamaChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OllamaCallOptions {
  model?: string;
  format?: 'json' | Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  bypassCircuit?: boolean;
}

export interface OllamaCallResult {
  ok: boolean;
  text: string;
  model: string;
  durationMs: number;
  errorKind: OllamaErrorKind;
  errorMessage: string | null;
}

/* ─────────────────── Single Constant Context & Environment Config ─────────────────── */

/**
 * ONE constant context window used on EVERY Ollama request (warmup, planner,
 * knowledge, document, summary, notice, readmission) so Ollama never unloads
 * and reloads the model mid-session.
 */
export const OLLAMA_NUM_CTX = (() => {
  const parsed = Number(process.env.OLLAMA_NUM_CTX || 4096);
  if (!Number.isFinite(parsed) || parsed < 1024) return 4096;
  return Math.min(16384, Math.floor(parsed));
})();

/**
 * Matches Ollama's OLLAMA_MAX_LOADED_MODELS setting (default 1 on CPU/low-VRAM
 * Windows machines). When <= 1, embeddings are skipped whenever loading an embed
 * model would evict the active chat model from RAM.
 */
export const OLLAMA_MAX_LOADED_MODELS = (() => {
  const parsed = Number(process.env.OLLAMA_MAX_LOADED_MODELS || 1);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(8, Math.floor(parsed));
})();

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const SAFE_KEEP_ALIVE_RE = /^(-1|0|\d+(?:ms|s|m|h))$/;

function resolveBaseUrl(): string {
  const raw = String(
    process.env.OLLAMA_BASE_URL || process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
  ).trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'http://127.0.0.1:11434';
    }
    return parsed.origin;
  } catch {
    return 'http://127.0.0.1:11434';
  }
}

const DEFAULT_MODEL = (() => {
  const envModel = String(process.env.OLLAMA_MODEL || 'qwen3.5:9b').trim();
  return SAFE_MODEL_RE.test(envModel) ? envModel : 'qwen3.5:9b';
})();

const PREFERRED_EMBED_MODELS = [
  'nomic-embed-text',
  'all-minilm',
  'mxbai-embed-large',
  'bge-m3',
  'snowflake-arctic-embed',
];

function resolveKeepAlive(): string {
  const raw = String(process.env.OLLAMA_KEEP_ALIVE || '30m').trim();
  return SAFE_KEEP_ALIVE_RE.test(raw) ? raw : '30m';
}

function resolveDefaultTimeoutMs(): number {
  const raw = Number(process.env.OLLAMA_TIMEOUT_MS || 40000);
  if (!Number.isFinite(raw) || raw < 3000) return 40000;
  return Math.min(raw, 120000);
}

let activeModelOverride: string | null = null;
let lastOllamaErrorKind: OllamaErrorKind = null;

/* ─────────────────── Status Cache (12 s TTL, 1.5 s Probe) ─────────────────── */

const STATUS_CACHE_TTL_MS = 12_000;
const HEALTH_PROBE_TIMEOUT_MS = 1_500;

let cachedStatusEntry: {
  key: string;
  expiresAt: number;
  status: LocalLlmStatus;
} | null = null;

let warmUpInFlight: Promise<boolean> | null = null;
let warmedUpModelKey: string | null = null;

/* ─────────────────── Serial Request Queue (Max 1 In-Flight) ─────────────────── */

let serialQueueTail: Promise<void> = Promise.resolve();

function enqueueOllamaSerial<T>(work: () => Promise<T>): Promise<T> {
  const result = serialQueueTail.then(work, work);
  serialQueueTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/* ─────────────────── Circuit Breaker (2 Timeouts -> 60 s Open) ─────────────────── */

const CIRCUIT_TIMEOUT_THRESHOLD = 2;
const CIRCUIT_OPEN_MS = 60_000;

let consecutiveTimeouts = 0;
let circuitOpenUntil = 0;

export function isOllamaCircuitOpen(): boolean {
  if (circuitOpenUntil <= 0) return false;
  if (Date.now() >= circuitOpenUntil) {
    // Auto-close after 60 s cooldown
    circuitOpenUntil = 0;
    consecutiveTimeouts = 0;
    return false;
  }
  return true;
}

export function getOllamaCircuitState(): {
  open: boolean;
  consecutiveTimeouts: number;
  remainingMs: number;
} {
  const open = isOllamaCircuitOpen();
  return {
    open,
    consecutiveTimeouts,
    remainingMs: open ? Math.max(0, circuitOpenUntil - Date.now()) : 0,
  };
}

function recordOllamaSuccess(): void {
  consecutiveTimeouts = 0;
  circuitOpenUntil = 0;
}

function recordOllamaTimeout(): void {
  consecutiveTimeouts += 1;
  if (consecutiveTimeouts >= CIRCUIT_TIMEOUT_THRESHOLD) {
    circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
  }
}

export function resetOllamaCircuitBreaker(): void {
  consecutiveTimeouts = 0;
  circuitOpenUntil = 0;
}

export function recordOllamaTimeoutForTest(): void {
  recordOllamaTimeout();
}

/* ─────────────────── Thinking Tag & Error Classification Helpers ─────────────────── */

export function stripModelThinkingTags(text: string): string {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<\/think>/gi, '')
    .trim();
}

function isThinkingModel(model: string): boolean {
  return /^(?:qwen3|deepseek-r1)/i.test(model.trim());
}

function buildConstantOptions(temperature: number, numPredict: number): Record<string, unknown> {
  return {
    num_ctx: OLLAMA_NUM_CTX,
    temperature,
    num_predict: numPredict,
    top_p: 0.9,
  };
}

export function getLastOllamaErrorKind(): OllamaErrorKind {
  return lastOllamaErrorKind;
}

export function resetOllamaStatusCache(): void {
  cachedStatusEntry = null;
}

/**
 * Maps internal OllamaErrorKind to the narrow UI payload field in types.ts
 * without changing AiAssistantResponsePayload's public type contract.
 */
export function toPayloadOllamaErrorKind(
  kind: OllamaErrorKind,
): 'ollama_offline' | 'model_unavailable' | 'inference_timeout' | null {
  if (kind === 'ollama_offline') return 'ollama_offline';
  if (kind === 'model_unavailable') return 'model_unavailable';
  if (kind === 'inference_timeout' || kind === 'model_loading') return 'inference_timeout';
  return null;
}

export function formatOllamaErrorMessage(kind: OllamaErrorKind, modelName?: string): string {
  const model = modelName || getActiveModel();
  switch (kind) {
    case 'ollama_offline':
      return `Ollama is offline at ${resolveBaseUrl()}. Start Ollama locally (e.g. \`ollama serve\`) for local LLM reasoning.`;
    case 'model_unavailable':
      return `Ollama is running, but model "${model}" is not installed. Pull it with \`ollama pull ${model}\`.`;
    case 'model_loading':
      return `Ollama is currently loading model "${model}" into memory. Please retry in a few seconds.`;
    case 'inference_timeout':
      return `Ollama timed out while running "${model}" (the service is reachable, not offline). Retry or reduce prompt complexity.`;
    case 'bad_json':
      return `Ollama ("${model}") returned malformed structured JSON; served safe fallback instead.`;
    default:
      return `Local Ollama ("${model}") could not complete this request.`;
  }
}

export const RECOMMENDED_LOCAL_MODELS = [
  {
    name: 'qwen3.5:9b',
    sizeLabel: '~6.6 GB',
    note: 'Default RGIL Ubuntu server model — higher accuracy for complex queries & parsing',
  },
  {
    name: 'qwen3.5:4b',
    sizeLabel: '~2.7 GB',
    note: 'Lighter fallback — faster on lower-RAM / CPU-only machines',
  },
  {
    name: 'llama3.2:3b',
    sizeLabel: '~2.0 GB',
    note: 'Very fast 3B Q4 model for low-RAM CPU machines',
  },
  {
    name: 'qwen2.5:3b',
    sizeLabel: '~1.9 GB',
    note: 'Fast 3B structured JSON and Indian academic text handling',
  },
  {
    name: 'phi3.5:3.8b',
    sizeLabel: '~2.2 GB',
    note: 'Compact high-precision analytical model',
  },
  {
    name: 'gemma2:2b',
    sizeLabel: '~1.6 GB',
    note: 'Ultra-lightweight model for older dual/quad-core CPUs',
  },
];

function getActiveModel(): string {
  return activeModelOverride || DEFAULT_MODEL;
}

export function getLocalLlmConfig(): LocalLlmConfig {
  return {
    baseUrl: resolveBaseUrl(),
    defaultModel: DEFAULT_MODEL,
    activeModel: getActiveModel(),
    timeoutMs: resolveDefaultTimeoutMs(),
    keepAlive: resolveKeepAlive(),
    numCtx: OLLAMA_NUM_CTX,
    maxLoadedModels: OLLAMA_MAX_LOADED_MODELS,
  };
}

export function setActiveLocalLlmModel(modelName: string): string {
  const cleaned = String(modelName || '').trim();
  if (!cleaned || !SAFE_MODEL_RE.test(cleaned)) {
    throw new Error('Invalid local model name. Use standard Ollama model tags like qwen3.5:9b.');
  }
  activeModelOverride = cleaned;
  cachedStatusEntry = null;
  warmedUpModelKey = null;
  return cleaned;
}

function modelMatchesTag(installedName: string, target: string): boolean {
  const a = installedName.toLowerCase();
  const b = target.toLowerCase();
  return a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);
}

/* ─────────────────── Health Probe (/api/tags + /api/ps, 1.5 s timeout, 12 s cache) ─────────────────── */

export async function checkLocalLlmStatus(forceRefresh = false): Promise<LocalLlmStatus> {
  const cfg = getLocalLlmConfig();
  const cacheKey = `${cfg.baseUrl}::${cfg.activeModel}`;
  const now = Date.now();

  if (!forceRefresh && cachedStatusEntry && cachedStatusEntry.key === cacheKey && cachedStatusEntry.expiresAt > now) {
    return {
      ...cachedStatusEntry.status,
      circuitOpen: isOllamaCircuitOpen(),
      cached: true,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);

  try {
    const [tagsRes, psRes] = await Promise.all([
      fetch(`${cfg.baseUrl}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      }),
      fetch(`${cfg.baseUrl}/api/ps`, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      }).catch(() => null),
    ]);

    if (!tagsRes.ok) {
      throw new Error(`Ollama returned HTTP ${tagsRes.status}`);
    }

    const tagsData = (await tagsRes.json()) as {
      models?: Array<{
        name?: string;
        size?: number;
        modified_at?: string;
        details?: { parameter_size?: string; quantization_level?: string };
      }>;
    };

    const installedModels: OllamaModelInfo[] = (tagsData.models || []).map((m) => ({
      name: String(m.name || ''),
      sizeBytes: Number(m.size || 0),
      parameterSize: String(m.details?.parameter_size || ''),
      quantization: String(m.details?.quantization_level || ''),
      modifiedAt: String(m.modified_at || ''),
    }));

    let loadedModels: string[] = [];
    if (psRes && psRes.ok) {
      try {
        const psData = (await psRes.json()) as { models?: Array<{ name?: string }> };
        loadedModels = (psData.models || []).map((m) => String(m.name || '')).filter(Boolean);
      } catch {
        loadedModels = [];
      }
    }

    const activeLower = cfg.activeModel.toLowerCase();
    const modelInstalled = installedModels.some((m) => modelMatchesTag(m.name, activeLower));
    const modelLoaded = loadedModels.some((m) => modelMatchesTag(m, activeLower));

    let effectiveActive = cfg.activeModel;
    if (!modelInstalled && installedModels.length > 0 && !activeModelOverride) {
      const preferred = RECOMMENDED_LOCAL_MODELS.find((rec) =>
        installedModels.some((inst) => modelMatchesTag(inst.name, rec.name)),
      );
      if (preferred) {
        const matched = installedModels.find((inst) => modelMatchesTag(inst.name, preferred.name));
        if (matched) effectiveActive = matched.name;
      } else {
        const nonEmbed = installedModels.find(
          (m) => !PREFERRED_EMBED_MODELS.some((e) => m.name.toLowerCase().includes(e)),
        );
        if (nonEmbed) effectiveActive = nonEmbed.name;
      }
    }

    const effectiveInstalled = installedModels.some((m) => modelMatchesTag(m.name, effectiveActive));
    const effectiveLoaded = loadedModels.some((m) => modelMatchesTag(m, effectiveActive));

    const errorKind: OllamaErrorKind = effectiveInstalled ? null : 'model_unavailable';
    if (errorKind) {
      lastOllamaErrorKind = errorKind;
    } else if (lastOllamaErrorKind === 'ollama_offline' || lastOllamaErrorKind === 'model_unavailable') {
      lastOllamaErrorKind = null;
    }

    const status: LocalLlmStatus = {
      online: true,
      baseUrl: cfg.baseUrl,
      configuredModel: cfg.defaultModel,
      activeModel: effectiveActive,
      modelInstalled: effectiveInstalled,
      modelLoaded: effectiveLoaded,
      loadedModels,
      circuitOpen: isOllamaCircuitOpen(),
      installedModels,
      recommendedModels: RECOMMENDED_LOCAL_MODELS,
      error: effectiveInstalled
        ? null
        : `Ollama is running, but model "${effectiveActive}" is not installed. Run: ollama pull ${effectiveActive}`,
      errorKind,
      cached: false,
      keepAlive: cfg.keepAlive,
    };

    cachedStatusEntry = {
      key: cacheKey,
      expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
      status,
    };

    return status;
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const errorKind: OllamaErrorKind = 'ollama_offline';
    lastOllamaErrorKind = errorKind;
    const status: LocalLlmStatus = {
      online: false,
      baseUrl: cfg.baseUrl,
      configuredModel: cfg.defaultModel,
      activeModel: cfg.activeModel,
      modelInstalled: false,
      modelLoaded: false,
      loadedModels: [],
      circuitOpen: isOllamaCircuitOpen(),
      installedModels: [],
      recommendedModels: RECOMMENDED_LOCAL_MODELS,
      error: isAbort
        ? `Ollama health check timed out after ${HEALTH_PROBE_TIMEOUT_MS}ms at ${cfg.baseUrl}.`
        : err instanceof Error
          ? err.message
          : 'Unable to connect to local Ollama service.',
      errorKind,
      cached: false,
      keepAlive: cfg.keepAlive,
    };
    cachedStatusEntry = {
      key: cacheKey,
      expiresAt: Date.now() + Math.min(STATUS_CACHE_TTL_MS, 5_000),
      status,
    };
    return status;
  } finally {
    clearTimeout(timer);
  }
}

/* ─────────────────── Model Warmup (Constant num_ctx, Serial Queue) ─────────────────── */

export async function warmUpOllamaModel(): Promise<boolean> {
  const status = await checkLocalLlmStatus();
  if (!status.online || !status.modelInstalled) return false;
  if (isOllamaCircuitOpen()) return false;

  const model = status.activeModel;
  const key = `${status.baseUrl}::${model}`;
  if (status.modelLoaded || warmedUpModelKey === key) {
    warmedUpModelKey = key;
    return true;
  }
  if (warmUpInFlight) return warmUpInFlight;

  warmUpInFlight = enqueueOllamaSerial(async () => {
    const cfg = getLocalLlmConfig();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const payload: Record<string, unknown> = {
        model,
        prompt: '',
        stream: false,
        keep_alive: cfg.keepAlive,
        options: {
          num_ctx: OLLAMA_NUM_CTX,
        },
      };
      if (isThinkingModel(model)) {
        payload.think = false;
      }
      const res = await fetch(`${cfg.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        warmedUpModelKey = key;
        recordOllamaSuccess();
        resetOllamaStatusCache();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      warmUpInFlight = null;
    }
  });

  return warmUpInFlight;
}

/* ─────────────────── Single Unified Gateway: ollamaCall ─────────────────── */

function classifyHttpFailure(statusCode: number, bodyText: string): OllamaErrorKind {
  const low = bodyText.toLowerCase();
  if (statusCode === 404 || low.includes('not found') || low.includes('does not exist')) {
    return 'model_unavailable';
  }
  if (statusCode === 503 || low.includes('loading model') || low.includes('server busy')) {
    return 'model_loading';
  }
  return 'ollama_offline';
}

function classifyCatchError(err: unknown): OllamaErrorKind {
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || /timeout|aborted/i.test(err.message)) {
      return 'inference_timeout';
    }
    if (/loading model/i.test(err.message)) {
      return 'model_loading';
    }
    if (/not found|model.*missing/i.test(err.message)) {
      return 'model_unavailable';
    }
  }
  return 'ollama_offline';
}

function defaultTimeoutForTask(task: OllamaTaskKind): number {
  switch (task) {
    case 'planner':
      return 8_000;
    case 'knowledge':
      return 40_000;
    case 'document':
      return 35_000;
    case 'readmission':
      return 45_000;
    case 'summary':
    case 'notice':
      return 35_000;
    case 'warmup':
      return 25_000;
    default:
      return resolveDefaultTimeoutMs();
  }
}

/**
 * Single unified Ollama gateway used by every LLM call in the backend.
 * Guarantees:
 * - Serial execution (max 1 in-flight Ollama request)
 * - Circuit breaker (2 consecutive timeouts -> 60 s open -> auto-close)
 * - ONE constant `num_ctx` (`OLLAMA_NUM_CTX`, default 4096)
 * - `think: false` for Qwen3 models + strips `message.thinking` and `<think>` blocks
 * - Exact truthful error classification (`ollama_offline` vs `inference_timeout` vs `model_loading` vs `model_unavailable` vs `bad_json`)
 */
export async function ollamaCall(
  task: OllamaTaskKind,
  messages: OllamaChatMessage[],
  opts: OllamaCallOptions = {},
): Promise<OllamaCallResult> {
  const started = Date.now();
  const cfg = getLocalLlmConfig();
  const targetModel = opts.model || getActiveModel();

  if (!opts.bypassCircuit && isOllamaCircuitOpen()) {
    lastOllamaErrorKind = 'inference_timeout';
    return {
      ok: false,
      text: '',
      model: targetModel,
      durationMs: Date.now() - started,
      errorKind: 'inference_timeout',
      errorMessage: `Ollama circuit breaker is open after repeated timeouts (${Math.ceil(getOllamaCircuitState().remainingMs / 1000)}s remaining). Serving rules-only answers.`,
    };
  }

  return enqueueOllamaSerial(async () => {
    const reqStarted = Date.now();
    const status = await checkLocalLlmStatus();
    if (!status.online) {
      lastOllamaErrorKind = 'ollama_offline';
      return {
        ok: false,
        text: '',
        model: targetModel,
        durationMs: Date.now() - reqStarted,
        errorKind: 'ollama_offline',
        errorMessage: formatOllamaErrorMessage('ollama_offline', targetModel),
      };
    }

    const modelToUse = opts.model || status.activeModel || cfg.activeModel;
    if (!opts.model && !status.modelInstalled) {
      lastOllamaErrorKind = 'model_unavailable';
      return {
        ok: false,
        text: '',
        model: modelToUse,
        durationMs: Date.now() - reqStarted,
        errorKind: 'model_unavailable',
        errorMessage: formatOllamaErrorMessage('model_unavailable', modelToUse),
      };
    }

    const timeoutMs = opts.timeoutMs ?? defaultTimeoutForTask(task);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const payload: Record<string, unknown> = {
        model: modelToUse,
        messages,
        stream: false,
        keep_alive: cfg.keepAlive,
        options: buildConstantOptions(opts.temperature ?? 0.2, opts.maxTokens ?? 420),
      };

      if (opts.format) {
        payload.format = opts.format;
      }
      if (isThinkingModel(modelToUse)) {
        payload.think = false;
      }

      const res = await fetch(`${cfg.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const kind = classifyHttpFailure(res.status, errBody);
        lastOllamaErrorKind = kind;
        return {
          ok: false,
          text: '',
          model: modelToUse,
          durationMs: Date.now() - reqStarted,
          errorKind: kind,
          errorMessage: formatOllamaErrorMessage(kind, modelToUse),
        };
      }

      const data = (await res.json()) as {
        message?: { content?: string; thinking?: string };
        response?: string;
        model?: string;
      };

      // Strictly discard data.message?.thinking and strip any inline <think> tags
      const rawContent = String(data.message?.content ?? data.response ?? '');
      const cleanText = stripModelThinkingTags(rawContent);
      const actualModel = String(data.model || modelToUse);

      recordOllamaSuccess();
      lastOllamaErrorKind = null;
      warmedUpModelKey = `${cfg.baseUrl}::${actualModel}`;

      if (opts.format && !safeParseJsonObject(cleanText)) {
        lastOllamaErrorKind = 'bad_json';
        return {
          ok: false,
          text: cleanText,
          model: actualModel,
          durationMs: Date.now() - reqStarted,
          errorKind: 'bad_json',
          errorMessage: formatOllamaErrorMessage('bad_json', actualModel),
        };
      }

      return {
        ok: true,
        text: cleanText,
        model: actualModel,
        durationMs: Date.now() - reqStarted,
        errorKind: null,
        errorMessage: null,
      };
    } catch (err) {
      const kind = classifyCatchError(err);
      lastOllamaErrorKind = kind;
      if (kind === 'inference_timeout') {
        recordOllamaTimeout();
      }
      return {
        ok: false,
        text: '',
        model: modelToUse,
        durationMs: Date.now() - reqStarted,
        errorKind: kind,
        errorMessage: formatOllamaErrorMessage(kind, modelToUse),
      };
    } finally {
      clearTimeout(timer);
    }
  });
}

/* ─────────────────── Backward-Compatible Safe Wrappers (ZERO numCtx overrides) ─────────────────── */

export async function callOllamaGenerateSafe(options: {
  system: string;
  prompt: string;
  jsonMode?: boolean;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  task?: OllamaTaskKind;
}): Promise<{ text: string; model: string; durationMs: number } | null> {
  const res = await ollamaCall(
    options.task || 'chat',
    [
      { role: 'system', content: options.system },
      { role: 'user', content: options.prompt },
    ],
    {
      format: options.jsonMode ? 'json' : undefined,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      timeoutMs: options.timeoutMs,
    },
  );
  if (!res.ok || !res.text) return null;
  return { text: res.text, model: res.model, durationMs: res.durationMs };
}

export async function callOllamaChatSafe(options: {
  messages: OllamaChatMessage[];
  jsonMode?: boolean;
  format?: 'json' | Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  task?: OllamaTaskKind;
}): Promise<{ text: string; model: string; durationMs: number } | null> {
  const res = await ollamaCall(options.task || 'chat', options.messages, {
    format: options.format || (options.jsonMode ? 'json' : undefined),
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    timeoutMs: options.timeoutMs,
  });
  if (!res.ok || !res.text) return null;
  return { text: res.text, model: res.model, durationMs: res.durationMs };
}

/* ─────────────────── Eviction-Safe Local Embeddings (BM25 Fallback When RAM Constrained) ─────────────────── */

export async function canLoadEmbeddingWithoutEviction(): Promise<{
  allowed: boolean;
  embedModel: string | null;
  reason: string;
}> {
  if (isOllamaCircuitOpen()) {
    return { allowed: false, embedModel: null, reason: 'circuit_open' };
  }
  const status = await checkLocalLlmStatus();
  if (!status.online) {
    return { allowed: false, embedModel: null, reason: 'ollama_offline' };
  }

  const embedCandidate = status.installedModels.find((m) =>
    PREFERRED_EMBED_MODELS.some((pref) => m.name.toLowerCase().includes(pref)),
  );
  if (!embedCandidate) {
    return { allowed: false, embedModel: null, reason: 'no_embed_model_installed' };
  }

  const loaded = status.loadedModels || [];
  const embedAlreadyLoaded = loaded.some((m) => modelMatchesTag(m, embedCandidate.name));
  if (embedAlreadyLoaded) {
    return { allowed: true, embedModel: embedCandidate.name, reason: 'already_loaded' };
  }

  // If Ollama only keeps 1 model in RAM (default on Windows CPU / low-VRAM),
  // loading an embed model would evict qwen3.5:4b and cause a 10–30 s reload!
  if (OLLAMA_MAX_LOADED_MODELS <= 1) {
    return {
      allowed: false,
      embedModel: null,
      reason: 'would_evict_chat_model',
    };
  }

  if (loaded.length >= OLLAMA_MAX_LOADED_MODELS) {
    return {
      allowed: false,
      embedModel: null,
      reason: 'max_loaded_models_reached',
    };
  }

  return { allowed: true, embedModel: embedCandidate.name, reason: 'slot_available' };
}

export async function callOllamaEmbedSafe(
  text: string,
): Promise<{ embedding: number[]; model: string } | null> {
  const input = String(text || '').trim().slice(0, 4000);
  if (!input) return null;

  const check = await canLoadEmbeddingWithoutEviction();
  if (!check.allowed || !check.embedModel) {
    return null;
  }

  const cfg = getLocalLlmConfig();
  const embedModel = check.embedModel;

  return enqueueOllamaSerial(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const res = await fetch(`${cfg.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: embedModel,
          input,
          keep_alive: cfg.keepAlive,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { embeddings?: number[][]; embedding?: number[] };
        const vec = Array.isArray(data.embeddings?.[0])
          ? data.embeddings[0]
          : Array.isArray(data.embedding)
            ? data.embedding
            : null;
        if (vec && vec.length > 0) {
          return { embedding: vec, model: embedModel };
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  });
}

/* ─────────────────── Legacy & Utility Helpers (Preserved for server.ts & readmissionParser.ts) ─────────────────── */

function normalizeBatchToken(token: string, availableBatches: string[]): string | null {
  const clean = token.trim().replace(/[-–—/]+/g, '–');
  const exact = availableBatches.find((b) => b.replace(/[-–—]+/g, '–') === clean);
  if (exact) return exact;
  const startYearMatch = clean.match(/^(\d{4})/);
  if (startYearMatch) {
    const prefix = startYearMatch[1];
    const matched = availableBatches.find((b) => b.startsWith(prefix));
    if (matched) return matched;
  }
  return null;
}

export function parseStudentQueryHeuristic(
  query: string,
  availableBatches: string[],
): StructuredStudentFilter {
  const q = query.trim();
  const low = q.toLowerCase();
  const filter: StructuredStudentFilter = {};

  if (/\bb\.?\s*a\.?\s*ll\.?\s*b\.?\b|5[\s-]*(?:yr|year)/i.test(low)) {
    filter.course = 'B.A. LL.B. (5-Year)';
  } else if (/\bll\.?\s*b\.?\b|3[\s-]*(?:yr|year)/i.test(low)) {
    filter.course = 'LL.B. (3-Year)';
  }

  const batchSpan = low.match(/\b(20\d{2})\s*[-–—/]\s*(\d{2,4})\b/);
  if (batchSpan) {
    const normalized = normalizeBatchToken(`${batchSpan[1]}–${batchSpan[2].slice(-2)}`, availableBatches);
    if (normalized) filter.batch = normalized;
  } else {
    const yearMatch = low.match(/\b(20[12]\d)\b/);
    if (yearMatch) {
      const normalized = normalizeBatchToken(yearMatch[1], availableBatches);
      if (normalized) filter.batch = normalized;
    }
  }

  if (/\b(?:female|girls?|women|woman)\b/i.test(low)) {
    filter.gender = 'Female';
  } else if (/\b(?:male|boys?|men|man)\b/i.test(low)) {
    filter.gender = 'Male';
  }

  if (/\b(?:no|zero|without|nil|0)\s+(?:arrear|arrears|backlog|backlogs)\b|\ball[\s-]*clear\b/i.test(low)) {
    filter.maxArrears = 0;
  } else {
    const moreArr = low.match(/(?:more\s+than|above|over|>|>=|at\s+least)\s*(\d+)\s*(?:arrear|arrears|backlog|backlogs)/i);
    const exactArr = low.match(/\b(\d+)\s*(?:arrear|arrears|backlog|backlogs)\b/i);
    if (moreArr) {
      filter.minArrears = Math.max(1, Number(moreArr[1]));
    } else if (exactArr) {
      filter.minArrears = Number(exactArr[1]);
      filter.maxArrears = Number(exactArr[1]);
    } else if (/\b(?:with|having|has|have)\s+(?:arrear|arrears|backlog|backlogs)\b/i.test(low)) {
      filter.minArrears = 1;
    }
  }

  if (/\bdiscontinued\b/i.test(low)) filter.status = 'Discontinued';
  else if (/\bprovisional\b/i.test(low)) filter.status = 'Provisional';
  else if (/\bfinal\b/i.test(low)) filter.status = 'Final';

  if (/\b(?:no|without|non)[\s-]*scholarship\b/i.test(low)) filter.scholarship = 'No';
  else if (/\b(?:scholarship|jvd|rtfs?|mtf)\b/i.test(low)) filter.scholarship = 'Yes';

  if (/\bdistinction\b/i.test(low)) filter.studentClass = 'Distinction';
  else if (/\bfirst\s+class\b/i.test(low)) filter.studentClass = 'First Class';
  else if (/\bsecond\s+class\b/i.test(low)) filter.studentClass = 'Second Class';

  const cgpaAbove = low.match(/(?:cgpa|gpa)\s*(?:above|over|>=|>|more\s+than|at\s+least)\s*(\d(?:\.\d{1,2})?)/i);
  const cgpaBelow = low.match(/(?:cgpa|gpa)\s*(?:below|under|<=|<|less\s+than)\s*(\d(?:\.\d{1,2})?)/i);
  if (cgpaAbove) filter.minCgpa = Number(cgpaAbove[1]);
  if (cgpaBelow) filter.maxCgpa = Number(cgpaBelow[1]);

  const topMatch = low.match(/\btop\s+(\d{1,2})\b/i);
  if (topMatch) {
    filter.sortBy = 'cgpa_desc';
    filter.limit = Math.min(50, Math.max(1, Number(topMatch[1])));
  }

  return filter;
}

export async function translateNaturalLanguageSearch(
  query: string,
  availableBatches: string[],
): Promise<{
  filter: StructuredStudentFilter;
  explanation: string;
  engine: 'ollama' | 'offline-rules';
  model: string;
  durationMs: number;
}> {
  const started = Date.now();
  const heuristic = parseStudentQueryHeuristic(query, availableBatches);
  return {
    filter: heuristic,
    explanation: 'Parsed using built-in deterministic filter rules.',
    engine: 'offline-rules',
    model: 'offline-deterministic',
    durationMs: Date.now() - started,
  };
}

export function sanitizeUniversalFilter(
  raw: Record<string, unknown> | null | undefined,
  profile: FullDatabaseProfile,
): UniversalStudentFilter {
  const f: UniversalStudentFilter = {};
  if (!raw || typeof raw !== 'object') return f;

  const strOrNull = (val: unknown): string | null => {
    if (typeof val !== 'string') return null;
    const t = val.trim();
    return t && t.toLowerCase() !== 'null' ? t : null;
  };
  const numOrNull = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  const courseRaw = strOrNull(raw.course);
  if (courseRaw) {
    if (/b\.?\s*a|5/i.test(courseRaw)) f.course = 'B.A. LL.B. (5-Year)';
    else if (/ll\.?\s*b|3/i.test(courseRaw)) f.course = 'LL.B. (3-Year)';
  }

  const batchRaw = strOrNull(raw.batch);
  if (batchRaw) {
    f.batch = resolveBatchAgainstDb(batchRaw, profile.batches) || batchRaw;
  }

  const genderRaw = strOrNull(raw.gender);
  if (genderRaw) {
    if (/^f/i.test(genderRaw)) f.gender = 'Female';
    else if (/^m/i.test(genderRaw)) f.gender = 'Male';
    else if (/^o/i.test(genderRaw)) f.gender = 'Other';
  }

  const statusRaw = strOrNull(raw.status);
  if (statusRaw) {
    if (/discont/i.test(statusRaw)) f.status = 'Discontinued';
    else if (/prov/i.test(statusRaw)) f.status = 'Provisional';
    else if (/final/i.test(statusRaw)) f.status = 'Final';
    else if (/arrear/i.test(statusRaw)) f.status = 'Arrears';
  }

  const schRaw = strOrNull(raw.scholarship);
  if (schRaw) {
    if (/^y|elig|true/i.test(schRaw)) f.scholarship = 'Yes';
    else if (/^n|false/i.test(schRaw)) f.scholarship = 'No';
  }

  const classRaw = strOrNull(raw.studentClass);
  if (classRaw) {
    if (/dist/i.test(classRaw)) f.studentClass = 'Distinction';
    else if (/first/i.test(classRaw)) f.studentClass = 'First Class';
    else if (/second/i.test(classRaw)) f.studentClass = 'Second Class';
    else if (/pass/i.test(classRaw)) f.studentClass = 'Pass';
    else if (/fail/i.test(classRaw)) f.studentClass = 'Fail';
  }

  const casteRaw = strOrNull(raw.caste);
  if (casteRaw) f.caste = casteRaw;
  const admRaw = strOrNull(raw.admissionCategory);
  if (admRaw) f.admissionCategory = admRaw;
  const specRaw = strOrNull(raw.specialCategory);
  if (specRaw) f.specialCategory = specRaw;
  const distRaw = strOrNull(raw.district);
  if (distRaw) f.district = distRaw;
  const bgRaw = strOrNull(raw.bloodGroup);
  if (bgRaw) f.bloodGroup = bgRaw.toUpperCase().replace(/\s+/g, '');
  const transferRaw = strOrNull(raw.transferStatus);
  if (transferRaw === 'Readmitted' || transferRaw === 'Transferred In' || transferRaw === 'Transferred Out') {
    f.transferStatus = transferRaw;
  }
  const failedSub = strOrNull(raw.failedSubject ?? raw.failedSubjectQuery);
  if (failedSub) f.failedSubject = failedSub;
  const searchTxt = strOrNull(raw.searchText);
  if (searchTxt) f.searchText = searchTxt;

  const minCgpa = numOrNull(raw.minCgpa);
  if (minCgpa !== null && minCgpa >= 0 && minCgpa <= 10) f.minCgpa = minCgpa;
  const maxCgpa = numOrNull(raw.maxCgpa);
  if (maxCgpa !== null && maxCgpa >= 0 && maxCgpa <= 10) f.maxCgpa = maxCgpa;
  const minArr = numOrNull(raw.minArrears);
  if (minArr !== null && minArr >= 0) f.minArrears = Math.floor(minArr);
  const maxArr = numOrNull(raw.maxArrears);
  if (maxArr !== null && maxArr >= 0) f.maxArrears = Math.floor(maxArr);

  if (raw.readmittedOnly === true) f.readmittedOnly = true;

  const sortRaw = strOrNull(raw.sortBy);
  if (
    sortRaw === 'cgpa_desc' ||
    sortRaw === 'cgpa_asc' ||
    sortRaw === 'arrears_desc' ||
    sortRaw === 'regNo_asc' ||
    sortRaw === 'name_asc' ||
    sortRaw === 'percentage_desc'
  ) {
    f.sortBy = sortRaw;
  }

  const lim = numOrNull(raw.limit);
  if (lim !== null && lim > 0) f.limit = Math.min(500, Math.floor(lim));

  // Prevent impossible contradiction: maxArrears === 0 AND status === 'Arrears'
  if (f.maxArrears === 0 && f.status === 'Arrears') {
    delete f.status;
  }

  return f;
}

export async function translateUniversalQuery(options: {
  query: string;
  profile: FullDatabaseProfile;
  baseFilter: UniversalStudentFilter;
  exactMemoryHit?: AiLearningMemoryRecord | null;
  matchedTermRules?: AiLearningMemoryRecord[];
  fewShotExamples?: AiLearningMemoryRecord[];
}): Promise<{
  filters: UniversalStudentFilter;
  engine: 'ollama' | 'offline-rules' | 'learned-memory';
  model: string;
  durationMs: number;
  note: string;
  ollamaOnline: boolean;
}> {
  const started = Date.now();
  const isMemory = Boolean(options.exactMemoryHit);
  return {
    filters: sanitizeUniversalFilter(options.baseFilter as Record<string, unknown>, options.profile),
    engine: isMemory ? 'learned-memory' : 'offline-rules',
    model: isMemory ? 'learned-memory' : 'offline-deterministic',
    durationMs: Date.now() - started,
    note: isMemory
      ? 'Resolved deterministically from verified admin memory.'
      : 'Resolved deterministically via Rules-First offline parser.',
    ollamaOnline: false,
  };
}

export async function narrateUniversalAnswer(options: {
  query: string;
  profile: FullDatabaseProfile;
  execution: UniversalQueryExecutionResult;
  useOllama?: boolean;
}): Promise<string> {
  const { execution } = options;
  if (execution.totalMatched === 0) {
    return 'No students matched the specified filter criteria in the live RGIL database.';
  }
  if (execution.groupBy && execution.breakdown.length > 0) {
    const top = execution.breakdown[0];
    return `Matched **${execution.totalMatched}** student(s) grouped by **${execution.groupBy}**. Highest group: **${top.label}** (${top.count} student(s), avg CGPA ${top.avgCgpa.toFixed(2)}).`;
  }
  if (execution.intent === 'count') {
    return `There are **${execution.totalMatched}** matching student(s) (average CGPA ${execution.matchedStats.avgCgpa.toFixed(2)}, ${execution.matchedStats.allClearCount} all-clear, ${execution.matchedStats.withArrearsCount} with arrears).`;
  }
  return `Found **${execution.totalMatched}** matching student(s) (average CGPA ${execution.matchedStats.avgCgpa.toFixed(2)}, ${execution.matchedStats.allClearCount} all-clear, ${execution.matchedStats.withArrearsCount} with arrears).`;
}

export async function answerWithLearnedKnowledge(options: {
  question: string;
  records: WebKnowledgeRecord[];
  profile: FullDatabaseProfile;
  newlyLearned?: boolean;
}): Promise<{
  answer: string;
  engine: 'ollama' | 'offline-rules';
  model: string;
  durationMs: number;
}> {
  const started = Date.now();
  const topHits = options.records.slice(0, 3);
  const contextText = topHits
    .map(
      (h, i) =>
        `[${i + 1}] ${h.topic} (${h.sourceName}):\n${h.summary}${h.keyFacts.length > 0 ? `\nKey facts: ${h.keyFacts.slice(0, 4).join('; ')}` : ''}`,
    )
    .join('\n\n');

  const res = await ollamaCall(
    'knowledge',
    [
      {
        role: 'system',
        content:
          'You are the RGIL Offline Academic & Legal Assistant. Answer concisely and accurately using the provided verified reference passages. Cite the topic/source when used. Never fabricate facts.',
      },
      {
        role: 'user',
        content: `${contextText ? `Reference Passages:\n${contextText}\n\n` : ''}Question: ${options.question}`,
      },
    ],
    { temperature: 0.25, maxTokens: 450, timeoutMs: 40_000 },
  );

  if (res.ok && res.text) {
    return {
      answer: res.text,
      engine: 'ollama',
      model: res.model,
      durationMs: res.durationMs,
    };
  }

  const offlineText =
    topHits.length > 0
      ? topHits.map((h) => `**${h.topic}** (${h.sourceName}): ${h.summary}`).join('\n\n')
      : formatOllamaErrorMessage(res.errorKind, res.model);

  return {
    answer: offlineText,
    engine: 'offline-rules',
    model: 'offline-deterministic',
    durationMs: Date.now() - started,
  };
}

export async function generateAcademicSummary(
  snapshot: AggregateSnapshot,
  customQuestion?: string,
): Promise<{
  text: string;
  engine: 'ollama' | 'offline-rules';
  model: string;
  durationMs: number;
}> {
  const started = Date.now();
  const factsBlock = [
    `Scope: ${snapshot.scopeLabel}`,
    `Total Students: ${snapshot.totalStudents} (Active: ${snapshot.activeStudents}, Discontinued: ${snapshot.discontinuedStudents})`,
    `Gender Split: Female ${snapshot.femaleCount}, Male ${snapshot.maleCount}`,
    `Scholarship Eligible (Yes): ${snapshot.scholarshipYesCount}`,
    `Academic Standing: All Clear ${snapshot.allClearCount}, With Arrears ${snapshot.withArrearsCount}`,
    `Average CGPA: ${snapshot.avgCgpa.toFixed(2)} | Distinction: ${snapshot.distinctionCount}, First Class: ${snapshot.firstClassCount}, Second Class: ${snapshot.secondClassCount}, Pass: ${snapshot.passClassCount}`,
    `Paper Pass Rate: ${snapshot.paperPassPct.toFixed(1)}% across ${snapshot.totalPapers} archived papers`,
    `Exam Result Turnaround: ${
      snapshot.avgExamTurnaroundDays !== null
        ? `${snapshot.avgExamTurnaroundDays} days average`
        : 'No declared exam cycles yet'
    } (${snapshot.pendingExamResultsCount} exam(s) awaiting result declaration)`,
    `Course Breakdown: ${snapshot.courseBreakdown
      .map((c) => `${c.course}: ${c.count} students, avg CGPA ${c.avgCgpa.toFixed(2)}, ${c.arrears} with arrears`)
      .join('; ')}`,
  ].join('\n');

  const res = await ollamaCall(
    'summary',
    [
      {
        role: 'system',
        content:
          'You are an Academic Administration Assistant for Rajiv Gandhi Institute of Law (RGIL), Kakinada (affiliated to Adikavi Nannaya University). Write concise, factual, executive-ready institutional briefings strictly using ONLY the verified numbers provided. Never invent statistics or student names. Keep output under 220 words with clean bullet points.',
      },
      {
        role: 'user',
        content: customQuestion
          ? `Verified Institution Metrics:\n${factsBlock}\n\nAdministrator Question: ${customQuestion}\n\nAnswer directly using only the verified metrics above.`
          : `Verified Institution Metrics:\n${factsBlock}\n\nWrite a concise Principal's Academic Review Summary highlighting strengths, arrears attention areas, and examination turnaround status.`,
      },
    ],
    { temperature: 0.25, maxTokens: 420 },
  );

  if (res.ok && res.text) {
    return {
      text: res.text,
      engine: 'ollama',
      model: res.model,
      durationMs: res.durationMs,
    };
  }

  const clearRate =
    snapshot.activeStudents > 0
      ? ((snapshot.allClearCount / snapshot.activeStudents) * 100).toFixed(1)
      : '0.0';
  const fallback = [
    `Academic Review Summary — ${snapshot.scopeLabel}`,
    '',
    `• Enrollment Overview: ${snapshot.totalStudents} total students (${snapshot.activeStudents} active, ${snapshot.discontinuedStudents} discontinued; ${snapshot.femaleCount} female, ${snapshot.maleCount} male).`,
    `• Academic Performance: Average CGPA stands at ${snapshot.avgCgpa.toFixed(2)} with an all-clear rate of ${clearRate}% (${snapshot.allClearCount} all-clear, ${snapshot.withArrearsCount} carrying arrears). Paper pass rate is ${snapshot.paperPassPct.toFixed(1)}% across ${snapshot.totalPapers} archived papers.`,
    `• Classifications: ${snapshot.distinctionCount} Distinction, ${snapshot.firstClassCount} First Class, ${snapshot.secondClassCount} Second Class, and ${snapshot.passClassCount} Pass candidates.`,
    `• Scholarships & Exams: ${snapshot.scholarshipYesCount} students are marked scholarship-eligible. ${
      snapshot.avgExamTurnaroundDays !== null
        ? `University results have been published in an average of ${snapshot.avgExamTurnaroundDays} days from the last exam date.`
        : 'No completed exam-to-result turnaround cycles are recorded yet.'
    }${
      snapshot.pendingExamResultsCount > 0
        ? ` ${snapshot.pendingExamResultsCount} examination schedule(s) are currently awaiting result declaration.`
        : ''
    }`,
  ].join('\n');

  return {
    text: fallback,
    engine: 'offline-rules',
    model: 'offline-deterministic',
    durationMs: Date.now() - started,
  };
}

export async function draftCollegeNotice(options: {
  noticeType: string;
  instructions: string;
  snapshot: AggregateSnapshot;
}): Promise<{
  text: string;
  engine: 'ollama' | 'offline-rules';
  model: string;
  durationMs: number;
}> {
  const started = Date.now();
  const todayLabel = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });

  const res = await ollamaCall(
    'notice',
    [
      {
        role: 'system',
        content: `You draft formal Indian Law College notices and circulars for Rajiv Gandhi Institute of Law (RGIL), Kakinada (affiliated to Adikavi Nannaya University). Format cleanly with: Institution Header, Date (${todayLabel}), CIRCULAR / NOTICE title, Subject line, clear body paragraphs, and Principal signature block. Use only facts given; leave [Date/Time] placeholders if not provided.`,
      },
      {
        role: 'user',
        content: `Notice Type: ${options.noticeType}\nScope: ${options.snapshot.scopeLabel} (${options.snapshot.activeStudents} active students, ${options.snapshot.withArrearsCount} with arrears, ${options.snapshot.scholarshipYesCount} scholarship eligible)\nAdministrator Instructions: ${options.instructions || 'Draft a standard formal college circular for students and faculty.'}`,
      },
    ],
    { temperature: 0.3, maxTokens: 480 },
  );

  if (res.ok && res.text) {
    return {
      text: res.text,
      engine: 'ollama',
      model: res.model,
      durationMs: res.durationMs,
    };
  }

  const fallback = [
    'RAJIV GANDHI INSTITUTE OF LAW, KAKINADA',
    '(Affiliated to Adikavi Nannaya University, Rajamahendravaram)',
    `Date: ${todayLabel}`,
    '',
    `NOTICE — ${options.noticeType.toUpperCase()}`,
    `Target Group: ${options.snapshot.scopeLabel}`,
    '',
    'All concerned students are hereby informed of the following administrative instructions:',
    '',
    options.instructions
      ? options.instructions
      : 'Students are requested to verify their examination registration, scholarship documentation, and semester result records with the Academic Section before the notified deadline.',
    '',
    `Reference Count (Internal): ${options.snapshot.activeStudents} active students in scope (${options.snapshot.withArrearsCount} with pending arrears; ${options.snapshot.scholarshipYesCount} scholarship eligible).`,
    '',
    'For any clarification, please contact the Examination & Academic Records Office during working hours.',
    '',
    'Sd/-',
    'PRINCIPAL',
    'Rajiv Gandhi Institute of Law, Kakinada',
  ].join('\n');

  return {
    text: fallback,
    engine: 'offline-rules',
    model: 'offline-deterministic',
    durationMs: Date.now() - started,
  };
}

function rowNeedsOllamaRefinement(entry: NormalizedReadmissionEntry): boolean {
  const cleanReg = cleanRegNoDigits(entry.regNo);
  const missingReg = cleanReg.length < 8;
  const missingName = entry.studentName.trim().length < 3;
  const missingTargetSem = !entry.targetSemester;
  const missingPrevSem = !entry.prevSemester && entry.direction !== 'transfer_in_rgil';
  const noisyName = /[^a-zA-Z.\s'-]{2,}|\d{3,}/.test(entry.studentName);
  const missingCollege = !entry.prevCollege.trim() && !entry.targetCollege.trim();
  return missingReg || missingName || missingTargetSem || missingPrevSem || noisyName || missingCollege;
}

export function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripModelThinkingTags(String(raw || ''))
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export interface ReadmissionOllamaResult {
  order: ParsedReadmissionOrder;
  ollamaStatus: 'used' | 'offline_fallback' | 'skipped_fast_mode' | 'not_needed';
  ollamaModel?: string;
  refinedRows: number;
}

export async function enhanceReadmissionWithLocalLlm(options: {
  order: ParsedReadmissionOrder;
  documentText: string;
  correctionHints: Array<{ fieldType: string; rawValue: string; correctedValue: string }>;
  useOllama: boolean;
}): Promise<ReadmissionOllamaResult> {
  const { order, documentText, correctionHints, useOllama } = options;

  if (!useOllama) {
    return { order, ollamaStatus: 'skipped_fast_mode', refinedRows: 0 };
  }

  const cleanDocText = String(documentText || '').trim();
  const isFullFallbackNeeded = order.entries.length === 0 && cleanDocText.length >= 60;
  const uncertainIndices = order.entries
    .map((entry, idx) => (rowNeedsOllamaRefinement(entry) ? idx : -1))
    .filter((idx) => idx >= 0);
  const headerIncomplete = !order.orderNo.trim() || !order.orderDate.trim();

  if (!isFullFallbackNeeded && uncertainIndices.length === 0 && !headerIncomplete) {
    return { order, ollamaStatus: 'not_needed', refinedRows: 0 };
  }

  const status = await checkLocalLlmStatus();
  if (!status.online || !status.modelInstalled || isOllamaCircuitOpen()) {
    return { order, ollamaStatus: 'offline_fallback', refinedRows: 0 };
  }

  const hintsBlock =
    correctionHints.length > 0
      ? `\nPreviously verified administrator corrections to respect:\n${correctionHints
          .slice(0, 15)
          .map((h) => `- [${h.fieldType}] "${h.rawValue}" -> "${h.correctedValue}"`)
          .join('\n')}`
      : '';

  if (isFullFallbackNeeded) {
    const resp = await ollamaCall(
      'readmission',
      [
        {
          role: 'system',
          content: `You are a university academic records analyst for Indian university readmission, break-of-study, and transfer (On-TC) proceedings (Law LL.B / B.A.LL.B, PG, MBA, MCA, UG).
Read the ENTIRE document text carefully, understand context (not fixed columns), and extract structured JSON.
Return ONLY valid JSON with keys:
{
  "orderNo": "string",
  "orderDate": "string",
  "academicYear": "YYYY-YY",
  "subject": "string",
  "rows": [
    {
      "sNo": "string",
      "studentName": "string",
      "regNo": "digits only",
      "prevCourse": "string",
      "prevAcademicYear": "YYYY-YY",
      "prevSemester": "number 1-10 or empty",
      "prevCollege": "string",
      "breakOfStudyYears": "string",
      "targetCourse": "string",
      "targetAcademicYear": "YYYY-YY",
      "targetSemester": "number 1-10 or empty",
      "targetCollege": "string",
      "remarks": "string"
    }
  ]
}
Never invent students or register numbers not present in the document.`,
        },
        {
          role: 'user',
          content: `${hintsBlock}\n\nDocument text:\n${cleanDocText.slice(0, 7500)}`,
        },
      ],
      { format: 'json', temperature: 0.1, maxTokens: 1200 },
    );

    if (!resp.ok) {
      return { order, ollamaStatus: 'offline_fallback', refinedRows: 0 };
    }

    const parsed = safeParseJsonObject(resp.text);
    if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 0) {
      const headerAy =
        parseAcademicYear(String(parsed.academicYear || ''))?.label || order.academicYear;
      const normalizedRows: NormalizedReadmissionEntry[] = [];
      for (let i = 0; i < parsed.rows.length; i++) {
        const r = parsed.rows[i];
        if (!r || typeof r !== 'object') continue;
        const rawRow = r as RawReadmissionRowInput;
        const name = String(rawRow.studentName || '').trim();
        const reg = cleanRegNoDigits(rawRow.regNo);
        if (!name && !reg) continue;
        const entry = normalizeReadmissionRow(rawRow, headerAy, normalizedRows.length);
        entry.validationFlags = [
          ...(entry.validationFlags || []),
          {
            severity: 'info',
            code: 'OLLAMA_REFINED',
            message: `Extracted contextually using local Ollama (${resp.model}) — please review before saving.`,
          },
        ];
        normalizedRows.push(entry);
      }

      if (normalizedRows.length > 0) {
        return {
          order: {
            ...order,
            orderNo: order.orderNo || String(parsed.orderNo || '').trim(),
            orderDate: order.orderDate || String(parsed.orderDate || '').trim(),
            academicYear: headerAy,
            subject: order.subject || String(parsed.subject || '').trim(),
            parserUsed: 'local-ollama',
            warning: undefined,
            entries: normalizedRows,
          },
          ollamaStatus: 'used',
          ollamaModel: resp.model,
          refinedRows: normalizedRows.length,
        };
      }
    }
    return { order, ollamaStatus: 'used', ollamaModel: resp.model, refinedRows: 0 };
  }

  const targetIndices = uncertainIndices.slice(0, 12);
  const compactRows = targetIndices.map((idx) => {
    const e = order.entries[idx];
    return {
      index: idx,
      sNo: e.sNo,
      studentName: e.studentName,
      regNo: e.regNo,
      prevCourse: e.prevCourseRaw,
      prevAcademicYear: e.prevAcademicYear,
      prevSemester: e.prevSemester,
      prevCollege: e.prevCollege,
      breakOfStudyYears: e.breakOfStudyYears,
      targetCourse: e.targetCourseRaw,
      targetAcademicYear: e.targetAcademicYear,
      targetSemester: e.targetSemester,
      targetCollege: e.targetCollege,
      remarks: e.remarks,
    };
  });

  const resp = await ollamaCall(
    'readmission',
    [
      {
        role: 'system',
        content: `You refine uncertain extracted fields from an Indian university Readmission / Break-of-Study / On-TC proceedings document.
Return ONLY valid JSON:
{
  "orderNo": "string or empty if already accurate",
  "orderDate": "string or empty",
  "patches": [
    {
      "index": 0,
      "studentName": "optional cleaned name",
      "regNo": "optional digits-only reg no",
      "prevCourse": "optional",
      "prevAcademicYear": "optional YYYY-YY",
      "prevSemester": "optional integer 1-10",
      "prevCollege": "optional",
      "breakOfStudyYears": "optional",
      "targetCourse": "optional",
      "targetAcademicYear": "optional YYYY-YY",
      "targetSemester": "optional integer 1-10",
      "targetCollege": "optional",
      "remarks": "optional"
    }
  ]
}
STRICT RULES:
1. Only fill missing, garbled, or clearly OCR-corrupted fields using evidence from the document text.
2. NEVER invent register numbers or overwrite already-valid values with blank strings.
3. Preserve student continuation semantics: previous semester/AY vs proposed target semester/AY.`,
      },
      {
        role: 'user',
        content: `Current Header: orderNo="${order.orderNo}", orderDate="${order.orderDate}", academicYear="${order.academicYear}"${hintsBlock}\n\nUncertain rows needing review:\n${JSON.stringify(compactRows, null, 2)}\n\nDocument excerpt:\n${cleanDocText.slice(0, 6000)}`,
      },
    ],
    { format: 'json', temperature: 0.1, maxTokens: 900 },
  );

  if (!resp.ok) {
    return { order, ollamaStatus: 'offline_fallback', refinedRows: 0 };
  }

  const parsed = safeParseJsonObject(resp.text);
  if (!parsed) {
    return { order, ollamaStatus: 'used', ollamaModel: resp.model, refinedRows: 0 };
  }

  const nextEntries = [...order.entries];
  let refinedCount = 0;

  if (Array.isArray(parsed.patches)) {
    for (const patchRaw of parsed.patches) {
      if (!patchRaw || typeof patchRaw !== 'object') continue;
      const p = patchRaw as Record<string, unknown>;
      const idx = Number(p.index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= nextEntries.length) continue;
      if (!targetIndices.includes(idx)) continue;

      const existing = nextEntries[idx];
      let changed = false;
      const nextRaw: RawReadmissionRowInput = {
        sNo: existing.sNo,
        studentName: existing.studentName,
        regNo: existing.regNo,
        prevCourse: existing.prevCourseRaw,
        prevAcademicYear: existing.prevAcademicYear,
        prevSemester: existing.prevSemester,
        prevCollege: existing.prevCollege,
        breakOfStudyYears: existing.breakOfStudyYears,
        targetCourse: existing.targetCourseRaw,
        targetAcademicYear: existing.targetAcademicYear,
        targetSemester: existing.targetSemester,
        targetCollege: existing.targetCollege,
        remarks: existing.remarks,
      };

      const pReg = cleanRegNoDigits(String(p.regNo || ''));
      if (cleanRegNoDigits(existing.regNo).length < 8 && pReg.length >= 8 && pReg.length <= 13) {
        nextRaw.regNo = pReg;
        changed = true;
      }
      const pName = String(p.studentName || '').trim().replace(/\s+/g, ' ');
      if (
        pName.length >= 3 &&
        (existing.studentName.trim().length < 3 || /[^a-zA-Z.\s'-]{2,}|\d{3,}/.test(existing.studentName)) &&
        !/\d{3,}/.test(pName)
      ) {
        nextRaw.studentName = pName;
        changed = true;
      }
      const pTargetSem = parseSemesterNumber(p.targetSemester as string | number | null);
      if (!existing.targetSemester && pTargetSem) {
        nextRaw.targetSemester = pTargetSem;
        changed = true;
      }
      const pPrevSem = parseSemesterNumber(p.prevSemester as string | number | null);
      if (!existing.prevSemester && pPrevSem) {
        nextRaw.prevSemester = pPrevSem;
        changed = true;
      }
      const pPrevAy = parseAcademicYear(String(p.prevAcademicYear || ''));
      if (!existing.prevAcademicYear && pPrevAy) {
        nextRaw.prevAcademicYear = pPrevAy.label;
        changed = true;
      }
      const pTargetAy = parseAcademicYear(String(p.targetAcademicYear || ''));
      if (!existing.targetAcademicYear && pTargetAy) {
        nextRaw.targetAcademicYear = pTargetAy.label;
        changed = true;
      }
      const pPrevCol = String(p.prevCollege || '').trim();
      if (!existing.prevCollege && pPrevCol.length >= 4) {
        nextRaw.prevCollege = pPrevCol;
        changed = true;
      }
      const pTargetCol = String(p.targetCollege || '').trim();
      if (!existing.targetCollege && pTargetCol.length >= 4) {
        nextRaw.targetCollege = pTargetCol;
        changed = true;
      }
      const pBreak = String(p.breakOfStudyYears || '').trim();
      if (!existing.breakOfStudyYears && pBreak && !/^[-–—]+$/.test(pBreak)) {
        nextRaw.breakOfStudyYears = pBreak;
        changed = true;
      }

      if (changed) {
        const rebuilt = normalizeReadmissionRow(nextRaw, order.academicYear, idx);
        rebuilt.appliedCorrections = existing.appliedCorrections;
        rebuilt.validationFlags = [
          ...(existing.validationFlags || []),
          {
            severity: 'info',
            code: 'OLLAMA_REFINED',
            message: `Uncertain fields refined by local Ollama (${resp.model}).`,
          },
        ];
        nextEntries[idx] = rebuilt;
        refinedCount++;
      }
    }
  }

  const nextOrderNo =
    !order.orderNo.trim() && String(parsed.orderNo || '').trim().length >= 5
      ? String(parsed.orderNo).trim()
      : order.orderNo;
  const nextOrderDate =
    !order.orderDate.trim() && String(parsed.orderDate || '').trim().length >= 6
      ? String(parsed.orderDate).trim()
      : order.orderDate;

  return {
    order: {
      ...order,
      orderNo: nextOrderNo,
      orderDate: nextOrderDate,
      entries: nextEntries,
    },
    ollamaStatus: 'used',
    ollamaModel: resp.model,
    refinedRows: refinedCount,
  };
}

export interface NotificationLlmPatch {
  usedLlm: boolean;
  reference?: string;
  title?: string;
  sessionLabel?: string;
  programmes?: Array<'LLB' | 'BALLB'>;
  semesters?: number[];
  regularFee?: number | null;
  backlogPerPaperFee?: number | null;
  backlogMaxFee?: number | null;
  registrationFee?: number | null;
  lastChanceRules?: Array<{ year: number; programme: 'LLB' | 'BALLB'; note: string }>;
}

export async function enhanceNotificationParseWithLocalLlm(options: {
  extractedText: string;
  needsFields: {
    reference: boolean;
    title: boolean;
    sessionLabel: boolean;
    programmes: boolean;
    semesters: boolean;
    fees: boolean;
    lastChance: boolean;
  };
}): Promise<NotificationLlmPatch> {
  const { extractedText, needsFields } = options;
  const anyNeeded = Object.values(needsFields).some(Boolean);
  if (!anyNeeded || String(extractedText || '').trim().length < 40) {
    return { usedLlm: false };
  }

  const status = await checkLocalLlmStatus();
  if (!status.online || !status.modelInstalled || isOllamaCircuitOpen()) {
    return { usedLlm: false };
  }

  const resp = await ollamaCall(
    'notice',
    [
      {
        role: 'system',
        content: `You extract ONLY missing fields from an Indian university law exam notification text.
Return ONLY valid JSON with keys:
{
  "reference": "string or empty",
  "title": "concise notification title or empty",
  "sessionLabel": "e.g. Dec 2026 or empty",
  "programmes": ["LLB" | "BALLB"],
  "semesters": [1..10 integers],
  "regularFee": number or null,
  "backlogPerPaperFee": number or null,
  "backlogMaxFee": number or null,
  "registrationFee": number or null,
  "lastChanceRules": [{ "year": 2022, "programme": "LLB"|"BALLB", "note": "string" }]
}
Do NOT return any dates for form inputs. Only include values actually found in the text.`,
      },
      {
        role: 'user',
        content: `Document text:\n${extractedText.slice(0, 6500)}`,
      },
    ],
    { format: 'json', temperature: 0.1, maxTokens: 700 },
  );

  if (!resp.ok) {
    return { usedLlm: false };
  }

  const parsed = safeParseJsonObject(resp.text);
  if (!parsed) {
    return { usedLlm: false };
  }

  const numOrNull = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  const programmes = Array.isArray(parsed.programmes)
    ? parsed.programmes.filter(
        (p): p is 'LLB' | 'BALLB' => p === 'LLB' || p === 'BALLB',
      )
    : undefined;

  const semesters = Array.isArray(parsed.semesters)
    ? parsed.semesters
        .map((s) => Number(s))
        .filter((s) => Number.isInteger(s) && s >= 1 && s <= 10)
    : undefined;

  const lastChanceRules = Array.isArray(parsed.lastChanceRules)
    ? parsed.lastChanceRules
        .filter(
          (r): r is { year: number; programme: 'LLB' | 'BALLB'; note: string } =>
            Boolean(r) &&
            typeof r === 'object' &&
            Number.isInteger(Number((r as Record<string, unknown>).year)) &&
            (['LLB', 'BALLB'] as const).includes(
              String((r as Record<string, unknown>).programme) as 'LLB' | 'BALLB',
            ),
        )
        .map((r) => ({
          year: Number(r.year),
          programme: r.programme,
          note: String(r.note || '').trim() || `Last chance for ${r.year} admitted ${r.programme} batch`,
        }))
    : undefined;

  return {
    usedLlm: true,
    reference: typeof parsed.reference === 'string' ? parsed.reference.trim() : undefined,
    title: typeof parsed.title === 'string' ? parsed.title.trim() : undefined,
    sessionLabel: typeof parsed.sessionLabel === 'string' ? parsed.sessionLabel.trim() : undefined,
    programmes,
    semesters,
    regularFee: numOrNull(parsed.regularFee),
    backlogPerPaperFee: numOrNull(parsed.backlogPerPaperFee),
    backlogMaxFee: numOrNull(parsed.backlogMaxFee),
    registrationFee: numOrNull(parsed.registrationFee),
    lastChanceRules,
  };
}

export function hashPromptKey(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 12);
}
