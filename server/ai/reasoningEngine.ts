/**
 * Layers 1, 2 & 4: Tiered Rules-First Reasoning & Planning Engine
 *
 * Strict Rules-First, LLM-Last Pipeline:
 * - Tier 0 (`tryFastPathPlan`, <5 ms, 0 DB, 0 RAG, 0 LLM):
 *   Token-based smalltalk, capability/help, pure calculation, conversation recall,
 *   and destructive/mutation confirmation gate.
 * - Tier 1 (`planDeterministicTier1`, <300 ms, 0 LLM):
 *   Deterministic lexicon parser for student/exam/results/readmission DB queries,
 *   multi-turn follow-up context inheritance, missing/blank field (`is_null`) parsing,
 *   negation-first arrears parsing (never emitting conflicting `status = Arrears`),
 *   curriculum queries, document intelligence, report drafting, and explicit knowledge routing.
 *   Zero conditions + explicit filter wording -> returns `clarification` instead of unfiltered dump.
 * - Tier 2 (`planWithLlm`, ONLY when Tier 1 confidence < 0.6):
 *   Single compact `/api/chat` call via unified `ollamaCall('planner', ...)` with
 *   `format: QUERY_PLAN_JSON_SCHEMA`, `temperature: 0`, `maxTokens: 300`, `timeoutMs: 8_000`,
 *   constant `OLLAMA_NUM_CTX`, `think: false`, hand-written JSON validator, max 1 repair retry.
 */

import {
  resolveBatchAgainstDb,
  type FullDatabaseProfile,
  type UniversalStudentFilter,
} from '../localAiAnalytics.ts';
import {
  isOllamaCircuitOpen,
  ollamaCall,
  safeParseJsonObject,
  type OllamaChatMessage,
  type OllamaErrorKind,
} from '../localLlm.ts';
import {
  analyzeConversationContext,
  classifySmalltalk,
  mergeConditionsWithContext,
  normalizeUtterance,
  stripLeadingGreeting,
  type ContextResolution,
} from './contextManager.ts';
import { resolveDynamicField } from './databaseIntelligence.ts';
import type {
  AiIntentCategory,
  AiResponseMode,
  AiStoredMessage,
  AiToolName,
  DiscoveredDatabaseSchema,
  DynamicFilterCondition,
  DynamicFilterOp,
  DynamicQuerySpec,
  DynamicTableName,
  PendingConfirmationAction,
  QueryPlan,
} from './types.ts';

export const TIER1_CONFIDENCE_THRESHOLD = 0.6;

/* ─────────────────── Shared Lexicons & Helpers ─────────────────── */

function extractCourseHint(text: string): 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)' | null {
  if (/\bb\.?\s*a\.?\s*ll\.?\s*b\.?\b|\bballb\b|5[\s-]*(?:yr|year)/i.test(text)) {
    return 'B.A. LL.B. (5-Year)';
  }
  if (/\bll\.?\s*b\.?\b|\bllb\b|3[\s-]*(?:yr|year)/i.test(text)) {
    return 'LL.B. (3-Year)';
  }
  return null;
}

function extractSemesterHint(text: string): number | null {
  const m1 = text.match(/\b(?:sem(?:ester)?)\s*[-:#]?\s*(\d{1,2})\b/i);
  if (m1) {
    const n = Number(m1[1]);
    if (n >= 1 && n <= 10) return n;
  }
  const m2 = text.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+sem(?:ester)?\b/i);
  if (m2) {
    const n = Number(m2[1]);
    if (n >= 1 && n <= 10) return n;
  }
  const romanMap: Record<string, number> = {
    i: 1,
    ii: 2,
    iii: 3,
    iv: 4,
    v: 5,
    vi: 6,
    vii: 7,
    viii: 8,
    ix: 9,
    x: 10,
  };
  const m3 = text.match(/\bsem(?:ester)?\s+(x|ix|viii|vii|vi|v|iv|iii|ii|i)\b/i);
  if (m3 && romanMap[m3[1].toLowerCase()]) return romanMap[m3[1].toLowerCase()];
  return null;
}

function extractBatchHint(
  text: string,
  profile: FullDatabaseProfile,
): { value: string; op: 'eq' | 'starts_with' } | null {
  const span = text.match(/\b(20\d{2})\s*[-–—/]\s*(\d{2,4})\b/);
  if (span) {
    const candidate = `${span[1]}–${span[2].slice(-2)}`;
    const resolved = resolveBatchAgainstDb(candidate, profile.batches);
    return { value: resolved || candidate, op: 'eq' };
  }
  const batchYear = text.match(/\b(?:batch|admission|admitted|year|only|from|in)\s*(?:of\s+)?(20[12]\d)\b|\b(20[12]\d)\s*(?:batch|cohort|students|intake)\b/i);
  const year = batchYear ? batchYear[1] || batchYear[2] : null;
  if (year) {
    const matches = profile.batches.filter((b) => b.startsWith(year));
    if (matches.length === 1) {
      return { value: matches[0], op: 'eq' };
    }
    return { value: year, op: 'starts_with' };
  }
  return null;
}

function buildStudentFilterBridge(conditions: DynamicFilterCondition[]): UniversalStudentFilter {
  const f: UniversalStudentFilter = {};
  for (const c of conditions) {
    if (c.field === 'course' && typeof c.value === 'string') {
      f.course = c.value as 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)';
    } else if (c.field === 'batch' && typeof c.value === 'string') {
      f.batch = c.value;
    } else if (c.field === 'gender' && typeof c.value === 'string') {
      f.gender = c.value as 'Male' | 'Female' | 'Other';
    } else if (c.field === 'bloodGroup' && c.op === 'eq' && typeof c.value === 'string') {
      f.bloodGroup = c.value;
    } else if (c.field === 'caste' && typeof c.value === 'string') {
      f.caste = c.value;
    } else if (c.field === 'district' && typeof c.value === 'string') {
      f.district = c.value;
    } else if (c.field === 'scholarship' && typeof c.value === 'string') {
      f.scholarship = c.value as 'Yes' | 'No';
    } else if (c.field === 'status' && typeof c.value === 'string') {
      f.status = c.value as 'Provisional' | 'Final' | 'Arrears' | 'Discontinued';
    } else if (c.field === 'cgpa' && typeof c.value === 'number') {
      if (c.op === 'gte' || c.op === 'gt') f.minCgpa = c.value;
      if (c.op === 'lte' || c.op === 'lt') f.maxCgpa = c.value;
    } else if (c.field === 'arrearsCount' && typeof c.value === 'number') {
      if (c.op === 'eq' && c.value === 0) f.maxArrears = 0;
      else if (c.op === 'lte') f.maxArrears = c.value;
      else if (c.op === 'gte') f.minArrears = c.value;
      else if (c.op === 'gt') f.minArrears = c.value + 1;
      else if (c.op === 'eq') {
        f.minArrears = c.value;
        f.maxArrears = c.value;
      }
    }
  }
  return f;
}

function detectMutationRequest(prompt: string): PendingConfirmationAction | null {
  const low = prompt.trim().toLowerCase();
  const isMutation =
    /\b(?:delete|remove|drop|truncate|wipe|erase|purge|modify|update|change|overwrite|bulk\s+edit|reset\s+all|mark\s+all\s+as)\b/i.test(
      low,
    ) &&
    /\b(?:student|students|record|records|database|table|results|marks|attendance|arrears|status|batch|order|orders)\b/i.test(
      low,
    );
  if (!isMutation) return null;

  const destructive = /\b(?:delete|remove|drop|truncate|wipe|erase|purge|reset\s+all)\b/i.test(low);
  return {
    actionType: destructive ? 'destructive' : 'modification',
    title: destructive ? 'Destructive Database Action Blocked' : 'Database Modification Requires Confirmation',
    description: `The AI Assistant operates in read-only query mode and cannot directly execute "${prompt.slice(0, 120)}".`,
    warning:
      'Use the dedicated Students / Results / Readmissions administrative module with appropriate permissions to perform write operations safely.',
    requiresSuperAdmin: destructive,
  };
}

/* ─────────────────── Tier 0: Fast Path (<5 ms, 0 DB, 0 RAG, 0 LLM) ─────────────────── */

export function tryFastPathPlan(options: {
  prompt: string;
  history: AiStoredMessage[];
  hasAttachment: boolean;
}): { plan: QueryPlan; fastPathTag: string } | null {
  const { prompt, history, hasAttachment } = options;
  if (hasAttachment) return null;

  const clean = prompt.trim();
  const norm = normalizeUtterance(clean);

  // 1. Token-based smalltalk (handles "hi", "hi goodevening", "good evening sir", "hello there", "gm", "thanks", etc.)
  const smalltalk = classifySmalltalk(norm);
  if (smalltalk) {
    return {
      fastPathTag: `tier0_smalltalk_${smalltalk}`,
      plan: {
        mode: 'conversational',
        intent: 'conversational',
        confidence: 1.0,
        reasoning: `Tier 0 fast-path: token-matched conversational smalltalk (${smalltalk}).`,
        selectedTools: [],
        shouldShowStudentList: false,
        preferredOutputFormat: 'short_answer',
        resolvedQuery: clean,
        usedConversationContext: false,
        courseHint: null,
        batchHint: null,
        semesterHint: null,
        studentFilters: {},
        plannerEngine: 'fast-path',
      },
    };
  }

  // 2. Capability / help / identity questions
  if (
    /^(?:who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do|help|how\s+do\s+you\s+work|your\s+capabilities|introduce\s+yourself|how\s+can\s+you\s+help(?:\s+me)?)[\s?!.]*$/i.test(
      norm.cleaned,
    )
  ) {
    return {
      fastPathTag: 'tier0_capability',
      plan: {
        mode: 'conversational',
        intent: 'conversational',
        confidence: 0.99,
        reasoning: 'Tier 0 fast-path: assistant capability / help query.',
        selectedTools: [],
        shouldShowStudentList: false,
        preferredOutputFormat: 'short_answer',
        resolvedQuery: clean,
        usedConversationContext: false,
        courseHint: null,
        batchHint: null,
        semesterHint: null,
        studentFilters: {},
        plannerEngine: 'fast-path',
      },
    };
  }

  // 3. Destructive / write-operation safety gate
  const mutation = detectMutationRequest(clean);
  if (mutation) {
    return {
      fastPathTag: 'tier0_mutation_guard',
      plan: {
        mode: 'task_execution',
        intent: 'task_execution',
        confidence: 1.0,
        reasoning: 'Tier 0 safety gate: blocked write/destructive request and returned confirmation warning.',
        selectedTools: [],
        shouldShowStudentList: false,
        preferredOutputFormat: 'confirmation',
        pendingConfirmation: mutation,
        resolvedQuery: clean,
        usedConversationContext: false,
        courseHint: null,
        batchHint: null,
        semesterHint: null,
        studentFilters: {},
        plannerEngine: 'fast-path',
      },
    };
  }

  // 4. Conversation recall ("what did I ask earlier", "summarize our chat")
  const ctx = analyzeConversationContext(clean, history);
  if (ctx.isConversationRecall) {
    return {
      fastPathTag: 'tier0_conversation_recall',
      plan: {
        mode: 'contextual_followup',
        intent: 'conversational',
        confidence: 0.99,
        reasoning: 'Tier 0 fast-path: conversation history recall.',
        selectedTools: ['conversation_recall'],
        shouldShowStudentList: false,
        preferredOutputFormat: 'table',
        resolvedQuery: clean,
        usedConversationContext: true,
        courseHint: null,
        batchHint: null,
        semesterHint: null,
        studentFilters: {},
        plannerEngine: 'fast-path',
      },
    };
  }

  // 5. Pure arithmetic / CGPA / percentage / attendance calculations (no DB entities mentioned)
  const mentionsDbEntities =
    /\b(?:students?|registered|enrolled|batch|ll\.?\s*b|arrears|backlogs|database|scholarship|caste|district|exam\s+schedule|results?)\b/i.test(
      norm.cleaned,
    );
  if (!mentionsDbEntities) {
    const isMathExpr =
      /^(?:(?:what\s+is|calculate|compute|eval(?:uate)?|solve)\s+)?[\d.(\s]+[\d.\s+\-*/%^×÷()]+[\d.)\s]*[?]?$/i.test(
        clean,
      ) && /[+\-*/%^×÷]/.test(clean);
    const isPercentOrCgpaOrAttendance =
      /\b(?:\d+(?:\.\d+)?\s*(?:%|percent)\s+of\s+\d+|\d+(?:\.\d+)?\s+out\s+of\s+\d+|\bcgpa\s+(?:of\s+)?\d+(?:\.\d+)?\s+to\s+percent|convert\s+\d+(?:\.\d+)?\s*cgpa|attendance\s+.*75%|\b(?:sum|avg|average|mean|min|max)\s*(?:of|\()\s*[\d.,\s]+)/i.test(
        clean,
      );
    if (isMathExpr || isPercentOrCgpaOrAttendance) {
      return {
        fastPathTag: 'tier0_calculation',
        plan: {
          mode: 'calculation',
          intent: 'calculation',
          confidence: 0.99,
          reasoning: 'Tier 0 fast-path: deterministic arithmetic/percentage/CGPA calculation.',
          selectedTools: ['calculate'],
          shouldShowStudentList: false,
          preferredOutputFormat: 'short_answer',
          calculationExpression: clean,
          resolvedQuery: clean,
          usedConversationContext: false,
          courseHint: null,
          batchHint: null,
          semesterHint: null,
          studentFilters: {},
          plannerEngine: 'fast-path',
        },
      };
    }
  }

  return null;
}

/* ─────────────────── Tier 1: Deterministic Lexicon Planner (<300 ms, 0 LLM) ─────────────────── */

const MISSING_FIELD_PATTERNS: Array<{
  re: RegExp;
  field: string;
  label: string;
}> = [
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available|recorded))\s+(?:a\s+)?blood\s*groups?\b|\bblood\s*groups?\s+(?:is\s+|are\s+)?(?:missing|blank|empty|null|not\s+(?:entered|filled|available))\b/i,
    field: 'bloodGroup',
    label: 'Blood Group is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+(?:aadhaar|aadhar)(?:\s*(?:no|number|numbers|card))?\b|\b(?:aadhaar|aadhar)(?:\s*(?:no|number|numbers))?\s+(?:is\s+|are\s+)?(?:missing|blank|empty)\b/i,
    field: 'aadhaarNumber',
    label: 'Aadhaar is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+(?:mobile|phone|contact)(?:\s*(?:no|number|numbers))?\b|\b(?:mobile|phone|contact)(?:\s*(?:no|number|numbers))?\s+(?:is\s+|are\s+)?(?:missing|blank|empty)\b/i,
    field: 'mobile',
    label: 'Mobile is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+e[\s-]*mails?(?:\s*(?:id|address))?\b|\be[\s-]*mails?\s+(?:is\s+|are\s+)?(?:missing|blank|empty)\b/i,
    field: 'email',
    label: 'Email is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+(?:dob|date\s+of\s+birth)\b/i,
    field: 'dob',
    label: 'Date of Birth is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+(?:apaar|abc)(?:\s*id)?\b/i,
    field: 'apaarId',
    label: 'APAAR ID is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+(?:caste|community)\b/i,
    field: 'caste',
    label: 'Caste is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+districts?\b/i,
    field: 'district',
    label: 'District is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+(?:photo|photos|photograph|picture)\b/i,
    field: 'photoUrl',
    label: 'Photo is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+father(?:'?s)?\s*name\b/i,
    field: 'fatherName',
    label: 'Father Name is missing',
  },
  {
    re: /\b(?:missing|blank|empty|null|no|without|not\s+(?:entered|filled|provided|available))\s+mother(?:'?s)?\s*name\b/i,
    field: 'motherName',
    label: 'Mother Name is missing',
  },
];

function extractStudentConditions(
  text: string,
  profile: FullDatabaseProfile,
  schema: DiscoveredDatabaseSchema,
): {
  conditions: DynamicFilterCondition[];
  includeDiscontinued: boolean;
  projectionColumns: string[];
  failedSubjectQuery: string | null;
} {
  const low = text.toLowerCase();
  const conditions: DynamicFilterCondition[] = [];
  const projectionColumns: string[] = [];
  const usedFields = new Set<string>();
  let includeDiscontinued = false;
  let failedSubjectQuery: string | null = null;

  const pushCond = (cond: DynamicFilterCondition) => {
    const key = `${cond.field.toLowerCase()}::${cond.op}::${String(cond.value ?? '')}`;
    if (usedFields.has(key)) return;
    usedFields.add(key);
    conditions.push(cond);
  };

  // 1. Missing / blank / empty field predicates FIRST (e.g., "missing blood groups")
  for (const item of MISSING_FIELD_PATTERNS) {
    if (item.re.test(text)) {
      const resolved = resolveDynamicField('students', item.field, schema);
      if (resolved.available) {
        pushCond({ field: resolved.canonicalKey, op: 'is_null', label: item.label });
        if (!projectionColumns.includes(resolved.canonicalKey)) {
          projectionColumns.push(resolved.canonicalKey);
        }
      }
    }
  }

  // 2. Arrears / backlogs negation & numeric count BEFORE any status keyword matching!
  let hasArrearsCountRule = false;
  if (
    /\b(?:no|zero|nil|without|0)\s+(?:pending\s+)?(?:arrear|arrears|backlog|backlogs)\b|\ball[\s-]*clear\b|\bcleared\s+all\s+(?:subjects|papers|exams)\b/i.test(
      low,
    )
  ) {
    pushCond({ field: 'arrearsCount', op: 'eq', value: 0, label: 'Arrears = 0 (All Clear)' });
    hasArrearsCountRule = true;
  } else {
    const gtMatch = low.match(
      /(?:more\s+than|above|over|>)\s*(\d+)\s*(?:arrear|arrears|backlog|backlogs)/i,
    );
    const gteMatch = low.match(
      /(?:at\s+least|>=|minimum)\s*(\d+)\s*(?:arrear|arrears|backlog|backlogs)/i,
    );
    const ltMatch = low.match(
      /(?:less\s+than|below|under|<)\s*(\d+)\s*(?:arrear|arrears|backlog|backlogs)/i,
    );
    const lteMatch = low.match(
      /(?:at\s+most|<=|up\s+to|maximum)\s*(\d+)\s*(?:arrear|arrears|backlog|backlogs)/i,
    );
    const exactMatch = low.match(/\b(\d+)\s+(?:pending\s+)?(?:arrear|arrears|backlog|backlogs)\b/i);

    if (gtMatch) {
      pushCond({
        field: 'arrearsCount',
        op: 'gt',
        value: Number(gtMatch[1]),
        label: `Arrears > ${gtMatch[1]}`,
      });
      hasArrearsCountRule = true;
    } else if (gteMatch) {
      pushCond({
        field: 'arrearsCount',
        op: 'gte',
        value: Number(gteMatch[1]),
        label: `Arrears >= ${gteMatch[1]}`,
      });
      hasArrearsCountRule = true;
    } else if (ltMatch) {
      pushCond({
        field: 'arrearsCount',
        op: 'lt',
        value: Number(ltMatch[1]),
        label: `Arrears < ${ltMatch[1]}`,
      });
      hasArrearsCountRule = true;
    } else if (lteMatch) {
      pushCond({
        field: 'arrearsCount',
        op: 'lte',
        value: Number(lteMatch[1]),
        label: `Arrears <= ${lteMatch[1]}`,
      });
      hasArrearsCountRule = true;
    } else if (exactMatch) {
      const n = Number(exactMatch[1]);
      pushCond({ field: 'arrearsCount', op: 'eq', value: n, label: `Arrears = ${n}` });
      hasArrearsCountRule = true;
    } else if (
      /\b(?:with|having|has|have|carrying|pending)\s+(?:arrear|arrears|backlog|backlogs)\b|\b(?:arrear|backlog)\s+students?\b/i.test(
        low,
      )
    ) {
      pushCond({ field: 'arrearsCount', op: 'gt', value: 0, label: 'Arrears > 0' });
      hasArrearsCountRule = true;
    }
  }

  // 3. Explicit blood group value (only if not already parsed as bloodGroup is_null)
  const hasMissingBlood = conditions.some((c) => c.field === 'bloodGroup' && c.op === 'is_null');
  if (!hasMissingBlood) {
    const bgMatch = text.match(
      /\b(AB|A|B|O)\s*(\+|\-|\+ve|-ve|positive|negative|pos|neg)\b/i,
    );
    if (bgMatch) {
      const group = bgMatch[1].toUpperCase();
      const sign = /-|neg/i.test(bgMatch[2]) ? '-' : '+';
      pushCond({
        field: 'bloodGroup',
        op: 'eq',
        value: `${group}${sign}`,
        label: `Blood Group = ${group}${sign}`,
      });
      projectionColumns.push('bloodGroup');
    }
  }

  // 4. Course
  const course = extractCourseHint(text);
  if (course) {
    pushCond({ field: 'course', op: 'eq', value: course, label: `Course = ${course}` });
  }

  // 5. Batch
  const batch = extractBatchHint(text, profile);
  if (batch) {
    pushCond({
      field: 'batch',
      op: batch.op,
      value: batch.value,
      label: batch.op === 'eq' ? `Batch = ${batch.value}` : `Batch starts with ${batch.value}`,
    });
  }

  // 6. Gender
  if (/\b(?:female|girls?|women|woman|ladies)\b/i.test(low)) {
    pushCond({ field: 'gender', op: 'eq', value: 'Female', label: 'Gender = Female' });
  } else if (/\b(?:male|boys?|men|man)\b/i.test(low)) {
    pushCond({ field: 'gender', op: 'eq', value: 'Male', label: 'Gender = Male' });
  }

  // 7. Status (NEVER emit status = Arrears when arrearsCount rule is present!)
  if (/\bdiscontinued\b/i.test(low)) {
    pushCond({ field: 'status', op: 'eq', value: 'Discontinued', label: 'Status = Discontinued' });
    includeDiscontinued = true;
  } else if (/\bprovisional\b/i.test(low)) {
    pushCond({ field: 'status', op: 'eq', value: 'Provisional', label: 'Status = Provisional' });
  } else if (/\bfinal\s+(?:status|students?|passed)\b|\bstatus\s*(?:=|is)\s*final\b/i.test(low)) {
    pushCond({ field: 'status', op: 'eq', value: 'Final', label: 'Status = Final' });
  }
  if (/\binclude\s+discontinued\b|\ball\s+including\s+discontinued\b/i.test(low)) {
    includeDiscontinued = true;
  }

  // 8. Scholarship
  if (/\b(?:no|without|non)[\s-]*scholarship\b|\bnot\s+(?:eligible\s+for\s+)?scholarship\b/i.test(low)) {
    pushCond({ field: 'scholarship', op: 'eq', value: 'No', label: 'Scholarship = No' });
  } else if (/\b(?:scholarship|jvd|rtf|mtf)\b/i.test(low)) {
    pushCond({ field: 'scholarship', op: 'eq', value: 'Yes', label: 'Scholarship = Yes' });
  }

  // 9. Caste / Category (skip if already caste is_null)
  if (!conditions.some((c) => c.field === 'caste' && c.op === 'is_null')) {
    const bcSub = text.match(/\bbc[\s-]*([a-e])\b/i);
    if (bcSub) {
      const val = `BC-${bcSub[1].toUpperCase()}`;
      pushCond({ field: 'caste', op: 'eq', value: val, label: `Caste = ${val}` });
    } else if (/\b(?:sc|st|oc|ebc)\b/i.test(text)) {
      const cm = text.match(/\b(sc|st|oc|ebc)\b/i);
      if (cm) {
        const val = cm[1].toUpperCase();
        pushCond({ field: 'caste', op: 'eq', value: val, label: `Caste = ${val}` });
      }
    } else if (/\bbc\s+(?:students?|category|caste)\b/i.test(low)) {
      pushCond({ field: 'caste', op: 'starts_with', value: 'BC', label: 'Caste = BC*' });
    }
  }

  // 10. Admission category / quota
  if (/\b(?:convener|lawcet)\b/i.test(low)) {
    pushCond({ field: 'admissionCategory', op: 'contains', value: 'Convener', label: 'Quota = Convener' });
  } else if (/\bmanagement\s*(?:quota|seat|students?)?\b/i.test(low)) {
    pushCond({ field: 'admissionCategory', op: 'contains', value: 'Management', label: 'Quota = Management' });
  } else if (/\bspot\s+(?:admission|quota|students?)\b/i.test(low)) {
    pushCond({ field: 'admissionCategory', op: 'contains', value: 'Spot', label: 'Quota = Spot' });
  }

  // 11. District (matched cleanly against live DB districts)
  if (!conditions.some((c) => c.field === 'district' && c.op === 'is_null')) {
    for (const dist of profile.districts) {
      if (dist.length >= 3 && new RegExp(`\\b${dist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) {
        pushCond({ field: 'district', op: 'eq', value: dist, label: `District = ${dist}` });
        break;
      }
    }
  }

  // 12. CGPA bounds
  const cgpaBetween = low.match(/(?:cgpa|gpa)\s*(?:between|from)\s*(\d(?:\.\d{1,2})?)\s*(?:and|to|-)\s*(\d(?:\.\d{1,2})?)/i);
  if (cgpaBetween) {
    pushCond({ field: 'cgpa', op: 'gte', value: Number(cgpaBetween[1]), label: `CGPA >= ${cgpaBetween[1]}` });
    pushCond({ field: 'cgpa', op: 'lte', value: Number(cgpaBetween[2]), label: `CGPA <= ${cgpaBetween[2]}` });
  } else {
    const cgpaAbove = low.match(/(?:cgpa|gpa)\s*(?:above|over|>|>=|more\s+than|at\s+least)\s*(\d(?:\.\d{1,2})?)/i);
    const cgpaBelow = low.match(/(?:cgpa|gpa)\s*(?:below|under|<|<=|less\s+than|at\s+most)\s*(\d(?:\.\d{1,2})?)/i);
    if (cgpaAbove) {
      const op: DynamicFilterOp = />=|at\s+least/i.test(cgpaAbove[0]) ? 'gte' : 'gt';
      pushCond({ field: 'cgpa', op, value: Number(cgpaAbove[1]), label: `CGPA ${op === 'gte' ? '>=' : '>'} ${cgpaAbove[1]}` });
    }
    if (cgpaBelow) {
      const op: DynamicFilterOp = /<=|at\s+most/i.test(cgpaBelow[0]) ? 'lte' : 'lt';
      pushCond({ field: 'cgpa', op, value: Number(cgpaBelow[1]), label: `CGPA ${op === 'lte' ? '<=' : '<'} ${cgpaBelow[1]}` });
    }
  }

  // 13. Student class (Distinction / First Class / Second Class)
  if (/\bdistinction\b/i.test(low)) {
    pushCond({ field: 'studentClass', op: 'eq', value: 'Distinction', label: 'Class = Distinction' });
  } else if (/\bfirst\s+class\b/i.test(low)) {
    pushCond({ field: 'studentClass', op: 'eq', value: 'First Class', label: 'Class = First Class' });
  } else if (/\bsecond\s+class\b/i.test(low)) {
    pushCond({ field: 'studentClass', op: 'eq', value: 'Second Class', label: 'Class = Second Class' });
  }

  // 14. Register number lookup (9–13 digits)
  const regMatch = text.match(/\b(\d{9,13})\b/);
  if (regMatch) {
    pushCond({ field: 'regNo', op: 'eq', value: regMatch[1], label: `Register No. = ${regMatch[1]}` });
  }

  // 15. Failed in specific subject ("failed in contract law", "arrears in torts")
  const failedSub = text.match(/\b(?:failed|arrear|arrears|backlog)\s+in\s+([a-z][a-z\s&-]{2,40})/i);
  if (failedSub && !/\b(?:all|any|some|semester|sem|course|batch|20\d{2})\b/i.test(failedSub[1])) {
    failedSubjectQuery = failedSub[1].trim().replace(/[?.!,]+$/, '');
  }

  // Keep reference to hasArrearsCountRule for clarity (already guarantees no status=Arrears conflict)
  void hasArrearsCountRule;

  return { conditions, includeDiscontinued, projectionColumns, failedSubjectQuery };
}

function detectGroupByField(text: string): string | null {
  const low = text.toLowerCase();
  if (/\b(?:course[\s-]*wise|by\s+course|per\s+course|each\s+course|compare\s+courses?|which\s+course)\b/i.test(low)) {
    return 'course';
  }
  if (/\b(?:batch[\s-]*wise|by\s+batch|per\s+batch|each\s+batch|compare\s+batches|which\s+batch)\b/i.test(low)) {
    return 'batch';
  }
  if (/\b(?:gender[\s-]*wise|by\s+gender|male\s+vs\s+female|boys\s+vs\s+girls|gender\s+(?:split|ratio|breakdown|distribution))\b/i.test(low)) {
    return 'gender';
  }
  if (/\b(?:caste[\s-]*wise|by\s+caste|category[\s-]*wise|caste\s+(?:breakdown|distribution))\b/i.test(low)) {
    return 'caste';
  }
  if (/\b(?:district[\s-]*wise|by\s+district|district\s+(?:breakdown|distribution))\b/i.test(low)) {
    return 'district';
  }
  if (/\b(?:blood\s*group[\s-]*wise|by\s+blood\s*group|blood\s*group\s+(?:breakdown|distribution))\b/i.test(low)) {
    return 'bloodGroup';
  }
  if (/\b(?:scholarship[\s-]*wise|by\s+scholarship)\b/i.test(low)) {
    return 'scholarship';
  }
  if (/\b(?:status[\s-]*wise|by\s+status)\b/i.test(low)) {
    return 'status';
  }
  return null;
}

const EXPLICIT_FILTER_WORDING_RE =
  /\b(?:missing|blank|empty|without|having|whose|where|only|above|over|below|under|between|greater\s+than|less\s+than|at\s+least|at\s+most|not\s+entered|not\s+filled|with\s+[a-z0-9]+)\b/i;

const BROAD_ALL_STUDENTS_RE =
  /\b(?:all\s+students|every\s+student|entire\s+(?:database|college|roster)|registered|enrolled|studying|total\s+students|how\s+many\s+students(?:\s+are\s+(?:there|registered|enrolled|studying|in\s+rgil|in\s+total))?)\b/i;

export function planDeterministicTier1(options: {
  prompt: string;
  history: AiStoredMessage[];
  profile: FullDatabaseProfile;
  schema: DiscoveredDatabaseSchema;
  hasAttachment: boolean;
  ctx?: ContextResolution;
}): QueryPlan {
  const { prompt, history, profile, schema, hasAttachment } = options;
  const ctx = options.ctx || analyzeConversationContext(prompt, history);
  const effectivePrompt = stripLeadingGreeting(prompt);
  const low = effectivePrompt.toLowerCase();
  const courseHint = extractCourseHint(effectivePrompt) || (ctx.isFollowUp ? ctx.previousState?.activeCourse || null : null);
  const semesterHint = extractSemesterHint(effectivePrompt) || (ctx.isFollowUp ? ctx.previousState?.activeSemester || null : null);

  // 1. Uploaded document analysis
  if (hasAttachment) {
    return {
      mode: 'document_intelligence',
      intent: 'document_analysis',
      confidence: 0.99,
      reasoning: 'Tier 1 deterministic: uploaded document attached for local extraction and DB cross-check.',
      selectedTools: ['document_analysis'],
      shouldShowStudentList: false,
      preferredOutputFormat: 'table',
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint: null,
      semesterHint,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 2. Curriculum queries (BEFORE student queries so "how many subjects in LL.B course" never hits students!)
  const isCurriculumQuery =
    /\b(?:curriculum|syllabus|subjects?|papers?|credits?|pass\s+marks?|max(?:imum)?\s+marks?|internal\s+marks?|external\s+marks?|exam\s+pattern|regulation|regulations|minimum\s+marks|attendance\s+rule|promotion\s+rule|detention\s+rule|total\s+semesters|how\s+many\s+semesters)\b/i.test(
      low,
    ) &&
    !/\b(?:failed\s+in|failing\s+more|failure\s+rate|pass\s+rate|highest\s+fail|students?\s+who\s+failed|students?\s+with)\b/i.test(
      low,
    );

  if (isCurriculumQuery) {
    return {
      mode: 'knowledge',
      intent: 'curriculum',
      confidence: 0.97,
      reasoning: 'Tier 1 deterministic: curriculum/syllabus/regulation question routed directly to curriculum_search (0 LLM calls).',
      selectedTools: ['curriculum_search'],
      shouldShowStudentList: false,
      preferredOutputFormat: 'table',
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint: null,
      semesterHint,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 3. Report / Notice / Circular drafting
  if (
    /\b(?:draft|write|prepare|generate|create)\s+(?:a\s+|an\s+|the\s+)?(?:college\s+|official\s+|formal\s+)?(?:notice|circular|memo|notification|advisory|principal'?s?\s+summary|executive\s+summary|academic\s+report)\b/i.test(
      low,
    )
  ) {
    return {
      mode: 'task_execution',
      intent: 'report_generation',
      confidence: 0.94,
      reasoning: 'Tier 1 deterministic: formal notice/report drafting routed to report_generator.',
      selectedTools: ['report_generator'],
      shouldShowStudentList: false,
      preferredOutputFormat: 'printable',
      wantsPrintable: true,
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint: null,
      semesterHint,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 4. Subject failure pattern / why students are failing analytics
  if (
    /\b(?:why\s+are\s+students\s+failing|failing\s+more|highest\s+fail(?:ure)?|most\s+failed\s+subjects?|hardest\s+subjects?|toughest\s+subjects?|subject[\s-]*wise\s+(?:fail|pass|result|performance)|pass\s+rate\s+by\s+subject)\b/i.test(
      low,
    )
  ) {
    return {
      mode: 'analytical',
      intent: 'results_analysis',
      confidence: 0.95,
      reasoning: 'Tier 1 deterministic: subject failure/pass rate analytics routed to analyze_data + results_analysis.',
      selectedTools: ['analyze_data'],
      shouldShowStudentList: false,
      preferredOutputFormat: 'table',
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint: null,
      semesterHint,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 5. Examination schedules & result turnaround
  if (
    /\b(?:exam\s+(?:schedule|schedules|timetable|dates?|calendar|turnaround)|upcoming\s+exams?|pending\s+results?|when\s+(?:is|are)\s+the\s+exam|result\s+turnaround|how\s+long\s+.*results?)\b/i.test(
      low,
    )
  ) {
    return {
      mode: 'database_query',
      intent: 'examination_query',
      confidence: 0.94,
      reasoning: 'Tier 1 deterministic: examination schedule / turnaround query.',
      selectedTools: ['examination_analysis'],
      shouldShowStudentList: false,
      preferredOutputFormat: 'table',
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint: null,
      semesterHint,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 6. Readmission orders / transfer / break-of-study records
  if (/\b(?:readmission|re-admission|break\s+of\s+study|on[\s-]*tc|transfer\s+orders?)\b/i.test(low)) {
    const wantsCount = /\b(?:how\s+many|count|total|number\s+of)\b/i.test(low);
    const dynamicQuery: DynamicQuerySpec = {
      table: /\bhistory|students?\b/i.test(low) ? 'readmission_history' : 'readmission_orders',
      operation: wantsCount ? 'count' : 'list',
      conditions: [],
      limit: 50,
    };
    return {
      mode: 'database_query',
      intent: 'student_search',
      confidence: 0.93,
      reasoning: 'Tier 1 deterministic: readmission records database query.',
      selectedTools: ['query_database'],
      shouldShowStudentList: false,
      preferredOutputFormat: wantsCount ? 'short_answer' : 'table',
      dynamicQuery,
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint: null,
      semesterHint,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 7. General legal / conceptual knowledge (NO student/database indicators -> direct to Tier 3 knowledge, skipping Tier 2 planner!)
  const mentionsStudentOrDb =
    /\b(?:student|students|reg(?:ister)?\s*no|hall\s*ticket|batch|cohort|registered|enrolled|cgpa|arrears?|backlogs?|blood\s*group|aadhaar|aadhar|mobile|scholarship|jvd|caste|district|discontinued|topper|top\s+\d+|database|records?|rgil\s+data)\b/i.test(
      low,
    );

  const isLegalOrGeneralKnowledge =
    !mentionsStudentOrDb &&
    !ctx.isFollowUp &&
    (/\b(?:explain|define|what\s+is|what\s+are|meaning\s+of|difference\s+between|distinguish\s+between|overview\s+of|summary\s+of|tell\s+me\s+about|write\s+a\s+note\s+on|short\s+note\s+on)\b/i.test(
      low,
    ) ||
      /\b(?:section\s+\d+|article\s+\d+|contract\s+act|indian\s+penal\s+code|bharatiya\s+nyaya|bharatiya\s+nagarik|bharatiya\s+sakshya|\bbns\b|\bbnss\b|\bbsa\b|\bipc\b|\bcrpc\b|\bcpc\b|constitution\s+of\s+india|tort|torts|jurisprudence|habeas\s+corpus|mandamus|certiorari|quo\s+warranto|negligence|consideration|estoppel|res\s+judicata|mens\s+rea|actus\s+reus|bar\s+council|aknu\s+affiliation)\b/i.test(
        low,
      ));

  if (isLegalOrGeneralKnowledge) {
    return {
      mode: 'knowledge',
      intent: 'general_knowledge',
      confidence: 0.95,
      reasoning: 'Tier 1 deterministic: legal/conceptual general-knowledge query routed to local RAG + Tier 3 knowledge synthesis (no DB query).',
      selectedTools: ['rag_knowledge_search', 'general_knowledge'],
      shouldShowStudentList: false,
      preferredOutputFormat: 'explanation',
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint: null,
      batchHint: null,
      semesterHint: null,
      studentFilters: {},
      plannerEngine: 'offline-planner',
    };
  }

  // 8. Student Database Queries & Multi-Turn Follow-Ups
  const extracted = extractStudentConditions(effectivePrompt, profile, schema);
  const groupBy = ctx.wantsBreakdownBy
    ? resolveDynamicField('students', ctx.wantsBreakdownBy, schema).canonicalKey
    : detectGroupByField(effectivePrompt);

  const wantsCount =
    ctx.wantsCountOnly ||
    /\b(?:how\s+many|count|total\s+number|total\s+count|total\s+(?:registered\s+)?students|number\s+of\s+students|strength|headcount)\b/i.test(
      low,
    );
  const wantsList =
    ctx.wantsListNow ||
    /\b(?:show|list|display|find|search|fetch|get|give\s+me|who\s+(?:are|is|has|have)|names?\s+of|students?\s+with|students?\s+without|students?\s+from|students?\s+in)\b/i.test(
      low,
    );
  const topMatch = low.match(/\b(?:top|highest|best)\s+(\d{1,2})\b/i);
  const wantsTop = Boolean(topMatch) || /\b(?:topper|toppers|highest\s+cgpa|rank\s+holders?|best\s+performers?)\b/i.test(low);
  const wantsCompare = /\b(?:compare|comparison|versus|\bvs\b|which\s+(?:course|batch|gender|caste|district)\s+has\s+the\s+(?:highest|most|lowest|least))\b/i.test(low);

  // Follow-up handling ("total count please", "only 2024 batch", "female only", "how many are female", "and B.A. LL.B.", "show remaining")
  if (ctx.isFollowUp && ctx.previousState) {
    const activeTable: DynamicTableName = ctx.inheritedTable || 'students';
    const mergedConditions = mergeConditionsWithContext(ctx.inheritedConditions, extracted.conditions);
    const prevOffset = ctx.previousState.lastOffset || 0;
    const prevReturned = ctx.previousState.lastReturnedCount || 0;
    const nextOffset = ctx.wantsRemainingOrNextPage ? prevOffset + prevReturned : 0;

    let operation: DynamicQuerySpec['operation'] = 'list';
    if (groupBy || wantsCompare) operation = wantsCompare ? 'compare' : 'aggregate';
    else if (wantsTop) operation = 'top';
    else if (wantsCount && !ctx.wantsListNow && !ctx.wantsRemainingOrNextPage) operation = 'count';
    else if (ctx.wantsListNow || ctx.wantsRemainingOrNextPage) operation = 'list';
    else if (ctx.previousState.lastMode === 'database_query' && ctx.previousState.lastReturnedCount === 0 && extracted.conditions.length === 0) {
      operation = 'count';
    } else if (extracted.conditions.length > 0 && wantsCount) {
      operation = 'count';
    } else {
      operation = 'list';
    }

    const dynamicQuery: DynamicQuerySpec = {
      table: activeTable,
      operation,
      conditions: mergedConditions,
      groupBy: groupBy || null,
      sortBy: wantsTop ? 'cgpa' : undefined,
      sortDir: wantsTop ? 'desc' : undefined,
      limit: topMatch ? Math.min(50, Math.max(1, Number(topMatch[1]))) : operation === 'list' ? 100 : 25,
      offset: nextOffset,
      includeDiscontinued: extracted.includeDiscontinued,
      projectionColumns:
        extracted.projectionColumns.length > 0
          ? extracted.projectionColumns
          : ctx.previousState.activeProjectionColumns,
      failedSubjectQuery: extracted.failedSubjectQuery,
    };

    const showList = activeTable === 'students' && (operation === 'list' || operation === 'top');
    const mode: AiResponseMode =
      operation === 'aggregate' || operation === 'compare' ? 'analytical' : 'contextual_followup';

    return {
      mode,
      intent: operation === 'aggregate' || operation === 'compare' ? 'academic_analytics' : 'student_search',
      confidence: 0.96,
      reasoning: `Tier 1 deterministic follow-up: inherited table=${activeTable} and merged ${ctx.inheritedConditions.length} prior + ${extracted.conditions.length} new condition(s) (op=${operation}).`,
      selectedTools: ['query_database'],
      shouldShowStudentList: showList,
      preferredOutputFormat:
        ctx.wantsPrintable
          ? 'printable'
          : operation === 'count'
            ? 'short_answer'
            : showList
              ? 'student_list'
              : 'table',
      wantsPrintable: ctx.wantsPrintable,
      dynamicQuery,
      resolvedQuery: ctx.resolvedQuery,
      usedConversationContext: true,
      carriedOverConditions: ctx.inheritedConditions,
      courseHint,
      batchHint:
        mergedConditions.find((c) => c.field === 'batch')?.value
          ? String(mergedConditions.find((c) => c.field === 'batch')!.value)
          : null,
      semesterHint,
      studentFilters: buildStudentFilterBridge(mergedConditions),
      plannerEngine: 'offline-planner',
    };
  }

  // Standalone Student DB Query
  const looksLikeStudentQuery =
    mentionsStudentOrDb ||
    extracted.conditions.length > 0 ||
    Boolean(groupBy) ||
    wantsTop ||
    Boolean(extracted.failedSubjectQuery);

  if (looksLikeStudentQuery) {
    // Empty-filter guard BEFORE execution: if prompt uses explicit filter wording (e.g. "students with hostel fee unpaid")
    // but 0 conditions could be mapped to stored columns and it's NOT a broad "all/registered students" query -> clarify!
    if (
      extracted.conditions.length === 0 &&
      !groupBy &&
      !wantsTop &&
      !extracted.failedSubjectQuery &&
      EXPLICIT_FILTER_WORDING_RE.test(effectivePrompt) &&
      !BROAD_ALL_STUDENTS_RE.test(effectivePrompt)
    ) {
      return {
        mode: 'clarification',
        intent: 'clarification',
        confidence: 0.92,
        reasoning:
          'Tier 1 safety guard: explicit filter wording detected but no stored student column matched; requesting clarification instead of returning unfiltered rows.',
        selectedTools: [],
        shouldShowStudentList: false,
        preferredOutputFormat: 'clarification',
        clarificationQuestion:
          'I could not map that filter to a stored field in the RGIL student database. Available student fields include Course (LL.B. / B.A. LL.B.), Batch, Gender, Blood Group, Arrears Count, CGPA, Caste, Scholarship, District, Status, Aadhaar, Mobile, and Email. Which field would you like to filter by?',
        resolvedQuery: effectivePrompt,
        usedConversationContext: false,
        courseHint,
        batchHint: null,
        semesterHint,
        studentFilters: {},
        plannerEngine: 'offline-planner',
      };
    }

    let operation: DynamicQuerySpec['operation'] = 'list';
    if (groupBy || wantsCompare) {
      operation = wantsCompare ? 'compare' : 'aggregate';
    } else if (wantsTop) {
      operation = 'top';
    } else if (wantsCount && !wantsList) {
      operation = 'count';
    } else if (wantsCount && wantsList) {
      operation = 'list';
    } else {
      operation = 'list';
    }

    const dynamicQuery: DynamicQuerySpec = {
      table: 'students',
      operation,
      conditions: extracted.conditions,
      groupBy: groupBy || null,
      sortBy: wantsTop ? 'cgpa' : /\b(?:highest|most)\s+arrears\b/i.test(low) ? 'arrearsCount' : undefined,
      sortDir: wantsTop || /\b(?:highest|most)\s+arrears\b/i.test(low) ? 'desc' : undefined,
      limit: topMatch ? Math.min(50, Math.max(1, Number(topMatch[1]))) : operation === 'top' ? 10 : 100,
      offset: 0,
      includeDiscontinued: extracted.includeDiscontinued,
      projectionColumns: extracted.projectionColumns,
      failedSubjectQuery: extracted.failedSubjectQuery,
    };

    const showList = operation === 'list' || operation === 'top';
    const isDataQuality = extracted.conditions.some((c) => c.op === 'is_null');

    return {
      mode: operation === 'aggregate' || operation === 'compare' ? 'analytical' : 'database_query',
      intent: isDataQuality
        ? 'data_verification'
        : operation === 'compare'
          ? 'comparison'
          : operation === 'aggregate'
            ? 'academic_analytics'
            : 'student_search',
      confidence: 0.96,
      reasoning: `Tier 1 deterministic SQL plan: table=students, op=${operation}, conditions=${extracted.conditions.length}${groupBy ? `, groupBy=${groupBy}` : ''}.`,
      selectedTools: ['query_database'],
      shouldShowStudentList: showList,
      preferredOutputFormat:
        ctx.wantsPrintable
          ? 'printable'
          : operation === 'count'
            ? 'short_answer'
            : showList
              ? 'student_list'
              : 'table',
      wantsPrintable: ctx.wantsPrintable,
      dynamicQuery,
      resolvedQuery: effectivePrompt,
      usedConversationContext: false,
      courseHint,
      batchHint:
        extracted.conditions.find((c) => c.field === 'batch')?.value
          ? String(extracted.conditions.find((c) => c.field === 'batch')!.value)
          : null,
      semesterHint,
      studentFilters: buildStudentFilterBridge(extracted.conditions),
      plannerEngine: 'offline-planner',
    };
  }

  // 9. Low-confidence fallback -> hands off to Tier 2 LLM Planner (if online) or Tier 3 Knowledge
  return {
    mode: 'knowledge',
    intent: 'general_knowledge',
    confidence: 0.45,
    reasoning: 'Tier 1 low confidence (<0.6): handing off to Tier 2 compact LLM planner.',
    selectedTools: ['rag_knowledge_search', 'general_knowledge'],
    shouldShowStudentList: false,
    preferredOutputFormat: 'explanation',
    resolvedQuery: effectivePrompt,
    usedConversationContext: false,
    courseHint,
    batchHint: null,
    semesterHint,
    studentFilters: {},
    plannerEngine: 'offline-planner',
  };
}

/* ─────────────────── Tier 2: Compact LLM Planner (ONLY when Tier 1 conf < 0.6) ─────────────────── */

const ALLOWED_MODES = new Set<AiResponseMode>([
  'conversational',
  'knowledge',
  'database_query',
  'analytical',
  'document_intelligence',
  'task_execution',
  'calculation',
  'contextual_followup',
  'clarification',
  'mixed_reasoning',
]);

const ALLOWED_TABLES = new Set<DynamicTableName>([
  'students',
  'results',
  'exam_schedules',
  'readmission_orders',
  'readmission_history',
  'sync_logs',
]);

const ALLOWED_OPS = new Set<DynamicFilterOp>([
  'eq',
  'neq',
  'contains',
  'starts_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'is_null',
  'is_not_null',
]);

const QUERY_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['mode', 'intent', 'confidence'],
  properties: {
    mode: {
      type: 'string',
      enum: ['knowledge', 'database_query', 'analytical', 'calculation', 'clarification', 'task_execution'],
    },
    intent: { type: 'string' },
    confidence: { type: 'number' },
    reasoning: { type: 'string' },
    clarificationQuestion: { type: ['string', 'null'] },
    dynamicQuery: {
      type: ['object', 'null'],
      properties: {
        table: { type: 'string', enum: ['students', 'results', 'exam_schedules', 'readmission_orders', 'readmission_history'] },
        operation: { type: 'string', enum: ['list', 'count', 'aggregate', 'compare', 'top'] },
        conditions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['field', 'op'],
            properties: {
              field: { type: 'string' },
              op: { type: 'string' },
              value: {},
            },
          },
        },
        groupBy: { type: ['string', 'null'] },
        limit: { type: 'number' },
      },
    },
  },
};

interface ValidatedLlmPlan {
  mode: AiResponseMode;
  intent: AiIntentCategory;
  confidence: number;
  reasoning: string;
  clarificationQuestion: string | null;
  dynamicQuery: DynamicQuerySpec | null;
}

function validateLlmPlanJson(raw: Record<string, unknown> | null): ValidatedLlmPlan | null {
  if (!raw) return null;
  const modeRaw = String(raw.mode || '').trim() as AiResponseMode;
  if (!ALLOWED_MODES.has(modeRaw)) return null;

  const confNum = Number(raw.confidence);
  const confidence = Number.isFinite(confNum) ? Math.max(0, Math.min(1, confNum)) : 0.7;
  const reasoning = String(raw.reasoning || 'Planned by local Ollama Tier 2 planner.').slice(0, 240);
  const clarificationQuestion =
    typeof raw.clarificationQuestion === 'string' && raw.clarificationQuestion.trim()
      ? raw.clarificationQuestion.trim()
      : null;

  let dynamicQuery: DynamicQuerySpec | null = null;
  if (raw.dynamicQuery && typeof raw.dynamicQuery === 'object' && !Array.isArray(raw.dynamicQuery)) {
    const dq = raw.dynamicQuery as Record<string, unknown>;
    const tableRaw = String(dq.table || 'students').trim() as DynamicTableName;
    const table: DynamicTableName = ALLOWED_TABLES.has(tableRaw) ? tableRaw : 'students';
    const opRaw = String(dq.operation || 'list').trim();
    const operation: DynamicQuerySpec['operation'] =
      opRaw === 'count' || opRaw === 'aggregate' || opRaw === 'compare' || opRaw === 'top' || opRaw === 'distinct'
        ? opRaw
        : 'list';

    const conditions: DynamicFilterCondition[] = [];
    if (Array.isArray(dq.conditions)) {
      for (const item of dq.conditions) {
        if (!item || typeof item !== 'object') continue;
        const c = item as Record<string, unknown>;
        const field = String(c.field || '').trim();
        const op = String(c.op || 'eq').trim() as DynamicFilterOp;
        if (!field || !ALLOWED_OPS.has(op)) continue;
        conditions.push({
          field,
          op,
          value:
            op === 'is_null' || op === 'is_not_null'
              ? undefined
              : (c.value as string | number | boolean | Array<string | number>),
        });
      }
    }

    dynamicQuery = {
      table,
      operation,
      conditions,
      groupBy: typeof dq.groupBy === 'string' && dq.groupBy.trim() ? dq.groupBy.trim() : null,
      limit: Number.isFinite(Number(dq.limit)) ? Math.min(100, Math.max(1, Number(dq.limit))) : 50,
    };
  }

  const intentMap: Record<AiResponseMode, AiIntentCategory> = {
    conversational: 'conversational',
    knowledge: 'general_knowledge',
    database_query: 'student_search',
    analytical: 'academic_analytics',
    document_intelligence: 'document_analysis',
    task_execution: 'report_generation',
    calculation: 'calculation',
    contextual_followup: 'student_search',
    clarification: 'clarification',
    mixed_reasoning: 'general_knowledge',
  };

  return {
    mode: modeRaw,
    intent: intentMap[modeRaw] || 'general_knowledge',
    confidence,
    reasoning,
    clarificationQuestion,
    dynamicQuery,
  };
}

function buildCompactSchemaSummary(schema: DiscoveredDatabaseSchema, profile: FullDatabaseProfile): string {
  return [
    `Tables: students(${schema.liveCounts.activeStudents} active), results(${schema.liveCounts.results}), exam_schedules(${schema.liveCounts.examSchedules}), readmission_orders(${schema.liveCounts.readmissionOrders})`,
    `Student fields: regNo, fullName, course (B.A. LL.B. (5-Year) | LL.B. (3-Year)), batch (${profile.batches.slice(0, 6).join(', ')}), gender, bloodGroup, arrearsCount (0=all clear), cgpa, status (Final|Provisional|Discontinued), scholarship (Yes|No), caste, district, aadhaarNumber, mobile, email`,
  ].join('\n');
}

export async function planWithLlm(options: {
  prompt: string;
  history: AiStoredMessage[];
  profile: FullDatabaseProfile;
  schema: DiscoveredDatabaseSchema;
  ctx: ContextResolution;
  tier1Plan: QueryPlan;
}): Promise<{
  plan: QueryPlan;
  usedLlm: boolean;
  llmCalls: number;
  model: string | null;
  errorKind: OllamaErrorKind;
}> {
  const { prompt, profile, schema, ctx, tier1Plan } = options;

  if (isOllamaCircuitOpen()) {
    return {
      plan: tier1Plan,
      usedLlm: false,
      llmCalls: 0,
      model: null,
      errorKind: 'inference_timeout',
    };
  }

  const systemPrompt = `You are a strict JSON query router for RGIL Law College (offline SQLite DB).
Choose the single best mode:
- "database_query" or "analytical": ONLY if the user asks about RGIL students, results, exam schedules, or readmissions. Emit dynamicQuery with exact field names. Use op "is_null" for missing/blank fields. Use arrearsCount eq 0 for zero arrears (NEVER status=Arrears).
- "knowledge": for Indian law, curriculum concepts, general explanations, or institutional guidance.
- "calculation": for numeric math/percentage/CGPA calculations.
- "clarification": if a requested student filter does not map to any stored column.
Return ONLY valid JSON matching the schema.`;

  const userPrompt = `${buildCompactSchemaSummary(schema, profile)}
${ctx.compactHistoryText ? `\nRecent turns:\n${ctx.compactHistoryText}` : ''}
${ctx.previousState?.activeTable ? `\nActive table: ${ctx.previousState.activeTable}; Active filters: ${JSON.stringify(ctx.previousState.activeConditions)}` : ''}

User message: "${prompt}"`;

  const messages: OllamaChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  let llmCalls = 0;
  let lastError: OllamaErrorKind = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    llmCalls++;
    const callMsgs =
      attempt === 0
        ? messages
        : [
            ...messages,
            {
              role: 'user' as const,
              content:
                'Your previous output was not valid JSON matching the schema. Return ONLY a single JSON object with keys: mode, intent, confidence, reasoning, dynamicQuery, clarificationQuestion.',
            },
          ];

    const res = await ollamaCall('planner', callMsgs, {
      format: QUERY_PLAN_JSON_SCHEMA,
      temperature: 0,
      maxTokens: 300,
      timeoutMs: 8_000,
    });

    if (!res.ok) {
      lastError = res.errorKind;
      // Only retry once on bad_json; do NOT retry on timeout/offline/unavailable
      if (res.errorKind !== 'bad_json') {
        break;
      }
      continue;
    }

    const parsed = validateLlmPlanJson(safeParseJsonObject(res.text));
    if (!parsed) {
      lastError = 'bad_json';
      continue;
    }

    const selectedTools: AiToolName[] =
      parsed.mode === 'database_query' || parsed.mode === 'analytical'
        ? ['query_database']
        : parsed.mode === 'calculation'
          ? ['calculate']
          : parsed.mode === 'clarification'
            ? []
            : ['rag_knowledge_search', 'general_knowledge'];

    const dq = parsed.dynamicQuery;
    const showList = Boolean(dq && dq.table === 'students' && (dq.operation === 'list' || dq.operation === 'top'));

    return {
      plan: {
        ...tier1Plan,
        mode: parsed.mode,
        intent: parsed.intent,
        confidence: parsed.confidence,
        reasoning: parsed.reasoning,
        selectedTools,
        shouldShowStudentList: showList,
        preferredOutputFormat:
          parsed.mode === 'clarification'
            ? 'clarification'
            : dq?.operation === 'count'
              ? 'short_answer'
              : showList
                ? 'student_list'
                : parsed.mode === 'knowledge'
                  ? 'explanation'
                  : 'table',
        clarificationQuestion: parsed.clarificationQuestion,
        dynamicQuery: dq,
        studentFilters: dq ? buildStudentFilterBridge(dq.conditions) : {},
        plannerEngine: 'ollama',
      },
      usedLlm: true,
      llmCalls,
      model: res.model,
      errorKind: null,
    };
  }

  return {
    plan: tier1Plan,
    usedLlm: false,
    llmCalls,
    model: null,
    errorKind: lastError,
  };
}

/**
 * Backward-compatible entrypoint combining Tier 1 deterministic planning + conditional Tier 2 LLM handoff.
 */
export async function understandAndPlanQuery(options: {
  prompt: string;
  history: AiStoredMessage[];
  profile: FullDatabaseProfile;
  schema: DiscoveredDatabaseSchema;
  hasAttachment: boolean;
  ollamaOnline: boolean;
}): Promise<{
  plan: QueryPlan;
  usedTier2Llm: boolean;
  llmCalls: number;
  plannerModel: string | null;
  errorKind: OllamaErrorKind;
}> {
  const ctx = analyzeConversationContext(options.prompt, options.history);
  const tier1 = planDeterministicTier1({
    prompt: options.prompt,
    history: options.history,
    profile: options.profile,
    schema: options.schema,
    hasAttachment: options.hasAttachment,
    ctx,
  });

  if (tier1.confidence >= TIER1_CONFIDENCE_THRESHOLD || !options.ollamaOnline) {
    return {
      plan: tier1,
      usedTier2Llm: false,
      llmCalls: 0,
      plannerModel: null,
      errorKind: null,
    };
  }

  const tier2 = await planWithLlm({
    prompt: options.prompt,
    history: options.history,
    profile: options.profile,
    schema: options.schema,
    ctx,
    tier1Plan: tier1,
  });

  return {
    plan: tier2.plan,
    usedTier2Llm: tier2.usedLlm,
    llmCalls: tier2.llmCalls,
    plannerModel: tier2.model,
    errorKind: tier2.errorKind,
  };
}

export const reasonAndPlanQuery = understandAndPlanQuery;
