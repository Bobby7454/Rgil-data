/**
 * Layer 9: Honest Response Composer
 *
 * Rules-First, LLM-Last response composition:
 * - Tier 0 conversational smalltalk & capability answers: instant template using `normalizeUtterance` (<1 ms, 0 LLM).
 * - Verified database counts, student lists, analytics, calculations, curriculum, confirmation & clarification:
 *   composed strictly from verified SQL/tool bundles (0 LLM calls, zero hallucinations).
 * - Tier 3 LLM prose ONLY when knowledge/RAG synthesis is actually needed AND not already produced
 *   by `general_knowledge` (single `ollamaCall('knowledge', ...)` with constant `OLLAMA_NUM_CTX`,
 *   `think: false`, `maxTokens <= 480`, `timeoutMs: 40_000`, top 3 RAG chunks).
 * - Honest model & error attribution: NEVER labels a template reply with an Ollama model name,
 *   and NEVER says "Ollama is offline" when Ollama timed out or is loading.
 */

import {
  formatOllamaErrorMessage,
  ollamaCall,
  type OllamaErrorKind,
} from '../localLlm.ts';
import { classifySmalltalk, normalizeUtterance } from './contextManager.ts';
import type {
  QueryPlan,
  ToolExecutionBundle,
} from './types.ts';

export interface ComposedAnswerResult {
  answer: string;
  engine: 'fast-path' | 'ollama' | 'offline-deterministic';
  model: string;
  llmCalls: number;
  errorKind: OllamaErrorKind;
}

export function buildOfflineConversationalReply(prompt: string): string {
  const norm = normalizeUtterance(prompt);
  const subtype = classifySmalltalk(norm);

  switch (subtype) {
    case 'goodmorning':
      return 'Good morning! How can I help you with RGIL student records, curriculum details, exam schedules, or legal topics today?';
    case 'goodafternoon':
      return 'Good afternoon! How can I assist you with RGIL academic records, student analytics, or curriculum questions?';
    case 'goodevening':
      return 'Good evening! I am ready to help with RGIL student records, batch analytics, curriculum details, or legal questions.';
    case 'goodnight':
      return 'Good night! Reach out anytime you need RGIL academic records or administrative assistance.';
    case 'how_are_you':
      return 'Doing well and ready to help! Ask me about student records, arrears, batch counts, curriculum, or Indian law concepts.';
    case 'thanks':
      return 'You are welcome! Let me know if you need another lookup, follow-up filter, or report.';
    case 'bye':
      return 'Goodbye! All records stay safely saved locally whenever you return.';
    case 'ack':
      return 'Got it. Let me know whenever you want to filter further, check counts, or ask a new question.';
    case 'greeting':
      return 'Hello! I am the RGIL Offline Academic Assistant. Ask me to count or filter students, check missing records, inspect curriculum subjects, analyze results, or explain legal topics.';
    default:
      break;
  }

  if (
    /\b(?:who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do|help|how\s+do\s+you\s+work|capabilities)\b/i.test(
      norm.cleaned,
    )
  ) {
    return [
      'I am the **RGIL Offline Academic Assistant** (100% local, zero cloud APIs).',
      '',
      'I can help you with:',
      '• **Student Queries & Follow-ups** — count registered students, filter by course, batch, gender, blood group, missing fields, arrears, or CGPA.',
      '• **Academic Analytics & Curriculum** — course/batch comparisons, subject failure rates, and AKNU LL.B. / B.A. LL.B. syllabus lookup.',
      '• **Exams, Documents & Notices** — check exam schedules, analyze uploaded PDFs/Excel files, and draft college circulars.',
      '• **Legal & General Knowledge** — explain Indian law statutes and concepts locally via Ollama when running.',
    ].join('\n');
  }

  return 'Hello! Ask me about RGIL student records, curriculum subjects, exam schedules, calculations, or legal concepts.';
}

export async function generateAdaptiveResponse(options: {
  prompt: string;
  plan: QueryPlan;
  bundles: ToolExecutionBundle[];
  ollamaOnline: boolean;
  conversationSummary?: string;
}): Promise<ComposedAnswerResult> {
  const { prompt, plan, bundles, ollamaOnline } = options;

  // 1. Tier 0 Conversational
  if (plan.mode === 'conversational') {
    return {
      answer: buildOfflineConversationalReply(prompt),
      engine: plan.plannerEngine === 'fast-path' ? 'fast-path' : 'offline-deterministic',
      model: plan.plannerEngine === 'fast-path' ? 'fast-path' : 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  // 2. Clarification
  if (plan.mode === 'clarification') {
    return {
      answer:
        plan.clarificationQuestion ||
        'Please specify which student field or criteria you would like to filter by (for example: course, batch, gender, blood group, arrears, or CGPA).',
      engine: 'offline-deterministic',
      model: 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  // 3. Pending Confirmation (write / destructive guard)
  if (plan.pendingConfirmation) {
    return {
      answer: `**${plan.pendingConfirmation.title}**\n\n${plan.pendingConfirmation.description}\n\n${plan.pendingConfirmation.warning}`,
      engine: 'fast-path',
      model: 'fast-path',
      llmCalls: 0,
      errorKind: null,
    };
  }

  // 4. Deterministic tool summaries (DB queries, analytics, calculations, curriculum, conversation recall)
  const dbOrAnalyticalMode =
    plan.mode === 'database_query' ||
    plan.mode === 'analytical' ||
    plan.mode === 'calculation' ||
    plan.mode === 'contextual_followup' ||
    plan.intent === 'curriculum';

  if (dbOrAnalyticalMode) {
    const primarySummary = bundles
      .map((b) => b.summary)
      .filter((s) => Boolean(s && s.trim()))
      .join('\n\n');

    return {
      answer: primarySummary || 'No matching records were found in the local RGIL database.',
      engine: plan.plannerEngine === 'fast-path' ? 'fast-path' : 'offline-deterministic',
      model: plan.plannerEngine === 'fast-path' ? 'fast-path' : 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  // 5. General Knowledge / Document / Report tool outputs
  const gkBundle = bundles.find((b) => b.tool === 'general_knowledge');
  const docBundle = bundles.find((b) => b.tool === 'document_analysis');
  const reportBundle = bundles.find((b) => b.tool === 'report_generator');

  if (docBundle?.summary) {
    const usedOllama = /\bby\s+[^\s)]+/i.test(docBundle.methodology || '') && docBundle.sources.some((s) => s.id === 'src_ollama_local');
    return {
      answer: docBundle.summary,
      engine: usedOllama ? 'ollama' : 'offline-deterministic',
      model: usedOllama ? docBundle.sources.find((s) => s.id === 'src_ollama_local')?.title || 'ollama' : 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  if (reportBundle?.summary) {
    return {
      answer: reportBundle.summary,
      engine: 'offline-deterministic',
      model: 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  // If general_knowledge tool already ran (either via Ollama or honest fallback), return its exact answer
  if (gkBundle?.summary) {
    const ollamaSource = gkBundle.sources.find((s) => s.id === 'src_ollama_local');
    const methodMatch = gkBundle.methodology?.match(/local(?:ly)?\s+(?:by|model)\s*\(?([a-zA-Z0-9._:/-]+)\)?/i);
    const ollamaModelUsed = ollamaSource
      ? ollamaSource.title.replace(/^Local Offline Model\s*\((.+)\)$/i, '$1').trim()
      : methodMatch?.[1] || null;
    const actuallyUsedOllama = Boolean(
      ollamaModelUsed &&
        gkBundle.methodology &&
        !/offline\s+RGIL\s+Knowledge\s+Base|not\s+available|timed\s+out|offline/i.test(gkBundle.methodology),
    );

    return {
      answer: gkBundle.summary,
      engine: actuallyUsedOllama ? 'ollama' : 'offline-deterministic',
      model: actuallyUsedOllama && ollamaModelUsed ? ollamaModelUsed : 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  // 6. Tier 3 Knowledge synthesis fallback (ONLY if general_knowledge wasn't already run)
  const ragBundle = bundles.find((b) => b.tool === 'rag_knowledge_search');
  if (ollamaOnline) {
    const ragContext = ragBundle?.rawContextForLlm ? `Local Reference Context:\n${ragBundle.rawContextForLlm.slice(0, 2600)}\n\n` : '';
    const res = await ollamaCall(
      'knowledge',
      [
        {
          role: 'system',
          content:
            'You are a concise, accurate Academic & Indian Law Assistant for Rajiv Gandhi Institute of Law (RGIL), Kakinada. Answer directly in 3-6 clear sentences or crisp bullet points. Cite local passages when provided. Never fabricate database figures.',
        },
        {
          role: 'user',
          content: `${ragContext}Question: ${prompt}`,
        },
      ],
      { temperature: 0.25, maxTokens: 480, timeoutMs: 40_000 },
    );

    if (res.ok && res.text) {
      return {
        answer: res.text,
        engine: 'ollama',
        model: res.model,
        llmCalls: 1,
        errorKind: null,
      };
    }

    if (ragBundle?.summary) {
      return {
        answer: `${ragBundle.summary}\n\n_(Note: ${formatOllamaErrorMessage(res.errorKind, res.model)})_`,
        engine: 'offline-deterministic',
        model: 'offline-deterministic',
        llmCalls: 1,
        errorKind: res.errorKind,
      };
    }

    return {
      answer: formatOllamaErrorMessage(res.errorKind, res.model),
      engine: 'offline-deterministic',
      model: 'offline-deterministic',
      llmCalls: 1,
      errorKind: res.errorKind,
    };
  }

  if (ragBundle?.summary) {
    return {
      answer: ragBundle.summary,
      engine: 'offline-deterministic',
      model: 'offline-deterministic',
      llmCalls: 0,
      errorKind: null,
    };
  }

  return {
    answer: formatOllamaErrorMessage('ollama_offline'),
    engine: 'offline-deterministic',
    model: 'offline-deterministic',
    llmCalls: 0,
    errorKind: 'ollama_offline',
  };
}
