/**
 * Master Rules-First, LLM-Last Orchestrator
 *
 * Pipeline:
 *   message -> Normalizer -> Router -> Tier 0 -> Tier 1 -> (Tier 2 if conf < 0.6) -> Tools -> Validator -> Composer
 *
 * Guarantees:
 * - Tier 0 (smalltalk, help, math, recall, safety gate): <5 ms, 0 DB, 0 RAG, 0 Ollama calls.
 * - Tier 1 (DB queries, follow-ups, missing fields, arrears, curriculum): <300 ms, 0 Ollama calls,
 *   no Ollama health probe needed unless Tier 2 or Tier 3 actually invokes the model.
 * - Tier 2 (compact LLM planner): ONLY runs when Tier 1 confidence < 0.6 and Ollama is online.
 * - Tier 3 (knowledge / document / report LLM prose): ONLY runs for knowledge/document/report tasks.
 * - Context state is persisted on EVERY turn so follow-ups ("total count please", "only 2024 batch")
 *   always inherit activeTable and activeConditions.
 * - Honest model & error attribution: never labels a rule/template reply with an Ollama model name,
 *   and never reports "Ollama is offline" when Ollama timed out.
 */

import {
  getCachedFullDatabaseProfile,
  loadAndAnalyzeFullDatabase,
  retrieveAndApplyMemories,
  type LoadedDatabaseDataset,
  type UniversalStudentFilter,
} from '../localAiAnalytics.ts';
import {
  checkLocalLlmStatus,
  getLastOllamaErrorKind,
  sanitizeUniversalFilter,
  toPayloadOllamaErrorKind,
  type AggregateSnapshot,
  type OllamaErrorKind,
} from '../localLlm.ts';
import {
  analyzeConversationContext,
  buildNextContextState,
  extractLatestContextState,
} from './contextManager.ts';
import {
  appendConversationMessage,
  createConversation,
  getOwnedConversation,
  getRecentConversationMessages,
} from './conversations.ts';
import { PerformanceTracker } from './perfLogger.ts';
import {
  planDeterministicTier1,
  planWithLlm,
  TIER1_CONFIDENCE_THRESHOLD,
  tryFastPathPlan,
} from './reasoningEngine.ts';
import { generateAdaptiveResponse } from './responseGenerator.ts';
import { discoverDatabaseSchema, wasLastSchemaDiscoveryCached } from './schemaDiscovery.ts';
import { executePlannedTools } from './toolRouter.ts';
import { runStudentSearchTool } from './tools.ts';
import type {
  AiAssistantResponsePayload,
  AiKeyMetric,
  AiToolName,
  DocumentAnalysisFinding,
  PrintableReportData,
  SourceReference,
  StructuredTable,
  StudentRecordHit,
  UploadedAttachmentInput,
  ValidationReport,
} from './types.ts';

function toolsRequireOllama(tools: AiToolName[]): boolean {
  return tools.some((t) => t === 'general_knowledge' || t === 'document_analysis' || t === 'report_generator');
}

function dedupeSources(sources: SourceReference[]): SourceReference[] {
  const seen = new Set<string>();
  const out: SourceReference[] = [];
  for (const s of sources) {
    const key = `${s.sourceType}::${s.title}::${s.section || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export async function runIntelligentAiChat(options: {
  userId: string;
  conversationId?: string;
  prompt: string;
  attachment?: UploadedAttachmentInput | null;
  overrideFilters?: Record<string, unknown> | null;
  buildSnapshot?: (course: string, batch: string) => AggregateSnapshot;
}): Promise<AiAssistantResponsePayload> {
  const perf = new PerformanceTracker();
  const started = Date.now();

  // 1. Preprocess & resolve conversation
  perf.start('preprocess');
  const prompt = String(options.prompt || '').trim();
  const hasAttachment = Boolean(options.attachment?.dataBase64);
  const hasOverrideFilters = Boolean(
    options.overrideFilters &&
      typeof options.overrideFilters === 'object' &&
      !Array.isArray(options.overrideFilters),
  );

  let conv = options.conversationId
    ? getOwnedConversation(options.conversationId, options.userId)
    : null;
  if (!conv) {
    const initialTitle = hasAttachment
      ? `Document: ${options.attachment!.fileName}`
      : prompt.slice(0, 72) || 'New Conversation';
    conv = createConversation(options.userId, initialTitle);
  }
  perf.end('preprocess');

  // 2. Load recent conversation history & append user message
  perf.start('context');
  const history = getRecentConversationMessages(conv.id, 8);
  const previousState = extractLatestContextState(history);
  const userMessageText = hasAttachment
    ? `${prompt || 'Analyze uploaded document'} [Attachment: ${options.attachment!.fileName}]`
    : prompt;

  appendConversationMessage({
    conversationId: conv.id,
    role: 'user',
    content: userMessageText,
    updateTitleIfFirst: true,
  });
  perf.end('context');

  // 3. Tier 0 Fast Path (<5 ms, 0 DB, 0 RAG, 0 Ollama)
  if (!hasOverrideFilters) {
    perf.start('planning');
    const fastHit = tryFastPathPlan({ prompt, hasAttachment, history });
    if (fastHit) {
      perf.end('planning');
      perf.markFastPath(fastHit.fastPathTag);
      perf.setOllamaStatus('skipped');

      perf.start('toolExecution');
      const { bundles } = await executePlannedTools({
        plan: fastHit.plan,
        prompt,
        history,
        ollamaOnline: false,
        perf,
      });
      perf.end('toolExecution');

      perf.start('responseGen');
      const composed = await generateAdaptiveResponse({
        prompt,
        plan: fastHit.plan,
        bundles,
        ollamaOnline: false,
      });
      perf.end('responseGen');

      const tables: StructuredTable[] = [];
      const metrics: AiKeyMetric[] = [];
      const sources: SourceReference[] = [];
      for (const b of bundles) {
        if (b.tables) tables.push(...b.tables);
        if (b.metrics) metrics.push(...b.metrics);
        if (b.sources) sources.push(...b.sources);
      }

      const nextContextState = buildNextContextState({
        mode: fastHit.plan.mode,
        intent: fastHit.plan.intent,
        question: prompt,
        previousState,
        bundles,
        answerPreview: composed.answer,
      });

      const durationMs = Date.now() - started;
      const perfSummary = perf.finish({ mode: fastHit.plan.mode, engine: composed.engine });
      const payload: AiAssistantResponsePayload = {
        conversationId: conv.id,
        messageId: '',
        mode: fastHit.plan.mode,
        intent: fastHit.plan.intent,
        toolsUsed: fastHit.plan.selectedTools,
        engine: composed.engine,
        model: composed.model,
        durationMs,
        answer: composed.answer,
        approachSummary: fastHit.plan.reasoning,
        metrics: metrics.length > 0 ? metrics : undefined,
        tables: tables.length > 0 ? tables : undefined,
        showStudentTable: false,
        contextState: nextContextState,
        pendingConfirmation: fastHit.plan.pendingConfirmation || undefined,
        sources: dedupeSources(sources),
        usedConversationContext: fastHit.plan.usedConversationContext,
        ollamaErrorKind: null,
        perf: perfSummary,
      };

      const saved = appendConversationMessage({
        conversationId: conv.id,
        role: 'assistant',
        content: composed.answer,
        intent: fastHit.plan.intent,
        toolsUsed: fastHit.plan.selectedTools,
        payload,
      });
      payload.messageId = saved.id;
      return payload;
    }
    perf.end('planning');
  }

  // 4. Schema & lightweight profile cache (lazy full dataset only if needed by legacy analytics tools)
  perf.start('schema');
  const schema = discoverDatabaseSchema();
  perf.markCache('schema', wasLastSchemaDiscoveryCached());
  const { profile, cached: profileCached } = getCachedFullDatabaseProfile();
  perf.markCache('profile', profileCached);
  let cachedDataset: LoadedDatabaseDataset | null = null;
  const getFullDataset = (): LoadedDatabaseDataset => {
    if (!cachedDataset) {
      cachedDataset = loadAndAnalyzeFullDatabase();
    }
    return cachedDataset;
  };
  perf.end('schema');

  // 5. Explicit UI filter override path (0 LLM calls)
  if (hasOverrideFilters && options.overrideFilters) {
    perf.setOllamaStatus('skipped');
    perf.markFastPath('override_filters');
    const sanitized = sanitizeUniversalFilter(options.overrideFilters, profile);
    const bundle = runStudentSearchTool(getFullDataset(), sanitized);
    const nextContextState = buildNextContextState({
      mode: 'database_query',
      intent: 'student_search',
      question: prompt || 'Filtered student lookup',
      previousState,
      bundles: [bundle],
      answerPreview: bundle.summary,
    });

    const durationMs = Date.now() - started;
    const perfSummary = perf.finish({ mode: 'database_query', engine: 'offline-deterministic' });
    const payload: AiAssistantResponsePayload = {
      conversationId: conv.id,
      messageId: '',
      mode: 'database_query',
      intent: 'student_search',
      toolsUsed: ['student_search'],
      engine: 'offline-deterministic',
      model: 'offline-deterministic',
      durationMs,
      answer: bundle.summary,
      methodology: bundle.methodology,
      metrics: bundle.metrics,
      tables: bundle.tables,
      students: bundle.students,
      totalMatchedStudents: bundle.totalMatchedStudents,
      showStudentTable: Boolean(bundle.students && bundle.students.length > 0),
      appliedFilters: sanitized as Record<string, unknown>,
      contextState: nextContextState,
      sources: bundle.sources,
      ollamaErrorKind: null,
      perf: perfSummary,
    };

    const saved = appendConversationMessage({
      conversationId: conv.id,
      role: 'assistant',
      content: bundle.summary,
      intent: 'student_search',
      toolsUsed: ['student_search'],
      payload,
    });
    payload.messageId = saved.id;
    return payload;
  }

  // 6. Learned admin memory lookup (fast deterministic override when high-confidence exact correction exists)
  const memMatch = !hasAttachment
    ? retrieveAndApplyMemories(prompt, {})
    : { exactMemoryHit: null, matchedTermRules: [], fewShotExamples: [], filterWithMemories: {} };
  const matchedMemoryRecords = [
    ...(memMatch.exactMemoryHit ? [memMatch.exactMemoryHit] : []),
    ...memMatch.matchedTermRules,
  ];
  const memoriesUsed = matchedMemoryRecords.map((m) => ({
    id: m.id,
    kind: m.kind,
    questionPattern: m.questionPattern,
  }));
  if (memMatch.exactMemoryHit && Object.keys(memMatch.filterWithMemories || {}).length > 0) {
    perf.setOllamaStatus('skipped');
    perf.markFastPath('learned_memory');
    const sanitized: UniversalStudentFilter = sanitizeUniversalFilter(
      memMatch.filterWithMemories as Record<string, unknown>,
      profile,
    );
    const bundle = runStudentSearchTool(getFullDataset(), sanitized);
    const nextContextState = buildNextContextState({
      mode: 'database_query',
      intent: 'student_search',
      question: prompt,
      previousState,
      bundles: [bundle],
      answerPreview: bundle.summary,
    });

    const durationMs = Date.now() - started;
    const perfSummary = perf.finish({ mode: 'database_query', engine: 'learned-memory' });
    const payload: AiAssistantResponsePayload = {
      conversationId: conv.id,
      messageId: '',
      mode: 'database_query',
      intent: 'student_search',
      toolsUsed: ['student_search'],
      engine: 'learned-memory',
      model: 'learned-memory',
      durationMs,
      answer: bundle.summary,
      methodology: bundle.methodology,
      metrics: bundle.metrics,
      tables: bundle.tables,
      students: bundle.students,
      totalMatchedStudents: bundle.totalMatchedStudents,
      showStudentTable: Boolean(bundle.students && bundle.students.length > 0),
      appliedFilters: sanitized as Record<string, unknown>,
      contextState: nextContextState,
      sources: bundle.sources,
      memoriesUsed,
      ollamaErrorKind: null,
      perf: perfSummary,
    };
    const saved = appendConversationMessage({
      conversationId: conv.id,
      role: 'assistant',
      content: bundle.summary,
      intent: 'student_search',
      toolsUsed: ['student_search'],
      payload,
    });
    payload.messageId = saved.id;
    return payload;
  }

  // 7. Tier 1 Deterministic Planner (<300 ms, 0 Ollama calls)
  perf.start('planning');
  const ctx = analyzeConversationContext(prompt, history);
  let plan = planDeterministicTier1({
    prompt,
    history,
    profile,
    schema,
    hasAttachment,
    ctx,
  });

  const needsTier2Llm = plan.confidence < TIER1_CONFIDENCE_THRESHOLD;
  const needsTier3Llm = toolsRequireOllama(plan.selectedTools);

  let ollamaOnline = false;
  let ollamaErrorKind: OllamaErrorKind = null;
  let plannerModel: string | null = null;
  let usedTier2Llm = false;

  // ONLY probe Ollama when Tier 2 or Tier 3 actually needs it!
  if (needsTier2Llm || needsTier3Llm) {
    perf.start('ollamaHealth');
    const llmStatus = await checkLocalLlmStatus();
    perf.end('ollamaHealth');
    perf.markCache('ollamaStatus', Boolean(llmStatus.cached));
    ollamaOnline = Boolean(llmStatus.online && llmStatus.modelInstalled);
    if (!ollamaOnline) {
      ollamaErrorKind = llmStatus.errorKind || (!llmStatus.online ? 'ollama_offline' : 'model_unavailable');
      perf.setOllamaStatus(toPayloadOllamaErrorKind(ollamaErrorKind) || 'ollama_offline');
    } else {
      perf.setOllamaStatus('online');
    }

    // 8. Tier 2 Compact LLM Planner (ONLY when Tier 1 confidence < 0.6)
    if (needsTier2Llm && ollamaOnline) {
      const tier2 = await planWithLlm({
        prompt,
        history,
        profile,
        schema,
        ctx,
        tier1Plan: plan,
      });
      for (let i = 0; i < tier2.llmCalls; i++) perf.recordLlmCall();
      plan = tier2.plan;
      usedTier2Llm = tier2.usedLlm;
      plannerModel = tier2.model;
      if (tier2.errorKind) {
        ollamaErrorKind = tier2.errorKind;
        perf.setOllamaStatus(toPayloadOllamaErrorKind(tier2.errorKind) || 'inference_timeout');
      }
    }
  } else {
    perf.setOllamaStatus('skipped');
  }
  perf.end('planning');

  // 9. Execute Selected Tools + Strict Validation
  perf.start('toolExecution');
  const { bundles } = await executePlannedTools({
    plan,
    prompt,
    history,
    profile,
    getFullDataset,
    schema,
    attachment: options.attachment,
    ollamaOnline,
    buildSnapshot: options.buildSnapshot,
    perf,
  });
  perf.end('toolExecution');

  // Track whether general_knowledge / document_analysis invoked Ollama
  const gkBundle = bundles.find((b) => b.tool === 'general_knowledge');
  if (gkBundle && ollamaOnline) {
    perf.recordLlmCall();
    const lastErr = getLastOllamaErrorKind();
    if (!gkBundle.ok && lastErr) {
      ollamaErrorKind = lastErr;
      perf.setOllamaStatus(toPayloadOllamaErrorKind(lastErr) || 'inference_timeout');
    }
  }

  // 10. Compose Honest Final Answer (0 LLM for DB/analytics/curriculum/calc; single Tier 3 call only if needed)
  perf.start('responseGen');
  const composed = await generateAdaptiveResponse({
    prompt,
    plan,
    bundles,
    ollamaOnline,
    conversationSummary: ctx.compactHistoryText,
  });
  perf.end('responseGen');

  for (let i = 0; i < composed.llmCalls; i++) perf.recordLlmCall();
  if (composed.errorKind) {
    ollamaErrorKind = composed.errorKind;
    perf.setOllamaStatus(toPayloadOllamaErrorKind(composed.errorKind) || 'inference_timeout');
  }

  // Aggregate structured outputs cleanly
  const metrics: AiKeyMetric[] = [];
  const tables: StructuredTable[] = [];
  const sources: SourceReference[] = [];
  const limitations: string[] = [];
  let students: StudentRecordHit[] | undefined;
  let totalMatchedStudents: number | undefined;
  let validation: ValidationReport | undefined;
  let printableReport: PrintableReportData | undefined;
  let documentFinding: DocumentAnalysisFinding | undefined;
  let methodology: string | undefined;

  for (const b of bundles) {
    if (b.metrics) metrics.push(...b.metrics);
    if (b.tables) tables.push(...b.tables);
    if (b.sources) sources.push(...b.sources);
    if (b.limitations) limitations.push(...b.limitations);
    if (b.students && b.students.length > 0 && !students) {
      students = b.students;
    }
    if (b.totalMatchedStudents !== undefined && totalMatchedStudents === undefined) {
      totalMatchedStudents = b.totalMatchedStudents;
    }
    if (b.validation && !validation) {
      validation = b.validation;
    }
    if (b.printableReport && !printableReport) {
      printableReport = b.printableReport;
    }
    if (b.documentFinding && !documentFinding) {
      documentFinding = b.documentFinding;
    }
    if (b.methodology && !methodology) {
      methodology = b.methodology;
    }
  }

  // Honest model/engine attribution: NEVER label with an Ollama model name unless Ollama actually wrote or planned it
  const finalEngine =
    composed.engine === 'ollama'
      ? 'ollama'
      : usedTier2Llm && plannerModel
        ? 'ollama'
        : composed.engine;
  const finalModel =
    composed.engine === 'ollama'
      ? composed.model
      : usedTier2Llm && plannerModel
        ? plannerModel
        : composed.model;

  const nextContextState = buildNextContextState({
    mode: plan.mode,
    intent: plan.intent,
    question: prompt,
    previousState,
    bundles,
    answerPreview: composed.answer,
  });

  const showStudentTable = Boolean(
    plan.shouldShowStudentList &&
      students &&
      students.length > 0 &&
      (!validation || validation.passed),
  );

  const durationMs = Date.now() - started;
  const perfSummary = perf.finish({ mode: plan.mode, engine: finalEngine });

  const payload: AiAssistantResponsePayload = {
    conversationId: conv.id,
    messageId: '',
    mode: plan.mode,
    secondaryModes: plan.secondaryModes,
    intent: plan.intent,
    toolsUsed: plan.selectedTools,
    engine: finalEngine,
    model: finalModel,
    durationMs,
    answer: composed.answer,
    approachSummary: plan.reasoning,
    methodology,
    limitations: limitations.length > 0 ? Array.from(new Set(limitations)) : undefined,
    validation,
    metrics: metrics.length > 0 ? metrics : undefined,
    tables: tables.length > 0 ? tables : undefined,
    students: showStudentTable ? students : undefined,
    totalMatchedStudents,
    showStudentTable,
    appliedFilters:
      Object.keys(plan.studentFilters || {}).length > 0
        ? (plan.studentFilters as Record<string, unknown>)
        : undefined,
    contextState: nextContextState,
    printableReport,
    pendingConfirmation: plan.pendingConfirmation || undefined,
    sources: dedupeSources(sources),
    documentFinding,
    usedConversationContext: plan.usedConversationContext,
    memoriesUsed: memoriesUsed.length > 0 ? memoriesUsed : undefined,
    ollamaErrorKind: finalEngine === 'ollama' ? null : toPayloadOllamaErrorKind(ollamaErrorKind),
    perf: perfSummary,
  };

  const saved = appendConversationMessage({
    conversationId: conv.id,
    role: 'assistant',
    content: composed.answer,
    intent: plan.intent,
    toolsUsed: plan.selectedTools,
    payload,
  });
  payload.messageId = saved.id;

  return payload;
}
