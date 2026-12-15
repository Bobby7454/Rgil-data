/**
 * Layer 0 & Layer 3: Utterance Normalizer + Conversation Context & Follow-Up Manager
 *
 * - `normalizeUtterance`: deterministic text normalization & tokenization shared across
 *   Tier 0 fast-path, smalltalk detection, follow-up resolution, and response composer.
 * - `classifySmalltalk`: token-based greeting/politeness detector (handles "hi goodevening",
 *   "hi good evening", "hello there", "gm", "good evening sir", "thanks", "hi how are you"
 *   in <1 ms with zero anchored-regex misses).
 * - `analyzeConversationContext` & `resolveFollowUp`: inherits `activeTable` and
 *   `activeConditions` across multi-turn follow-ups ("total count please", "only 2024 batch",
 *   "female only", "how many are female", "and B.A. LL.B.", "show remaining").
 */

import type {
  AiAssistantResponsePayload,
  AiIntentCategory,
  AiResponseMode,
  AiStoredMessage,
  ConversationContextState,
  DynamicFilterCondition,
  DynamicTableName,
  ToolExecutionBundle,
} from './types.ts';

/* ─────────────────── Shared Normalizer & Token-Based Smalltalk Detector ─────────────────── */

export type SmalltalkSubtype =
  | 'goodmorning'
  | 'goodafternoon'
  | 'goodevening'
  | 'goodnight'
  | 'how_are_you'
  | 'thanks'
  | 'bye'
  | 'ack'
  | 'greeting';

export interface NormalizedUtterance {
  raw: string;
  cleaned: string;
  canonical: string;
  tokens: string[];
  wordCount: number;
}

const SMALLTALK_LEXICON = new Set<string>([
  'hi',
  'hello',
  'hey',
  'there',
  'good',
  'goodmorning',
  'goodafternoon',
  'goodevening',
  'goodnight',
  'goodday',
  'morning',
  'afternoon',
  'evening',
  'night',
  'sir',
  'madam',
  'mam',
  'maam',
  'bro',
  'friend',
  'team',
  'assistant',
  'ai',
  'bot',
  'rgil',
  'how',
  'are',
  'you',
  'u',
  'r',
  'howareyou',
  'doing',
  'today',
  'fine',
  'well',
  'great',
  'thanks',
  'thank',
  'thankyou',
  'lot',
  'much',
  'so',
  'very',
  'ok',
  'okay',
  'got',
  'it',
  'sure',
  'awesome',
  'cool',
  'nice',
  'perfect',
  'wonderful',
  'noted',
  'understood',
  'bye',
  'goodbye',
  'see',
  'ya',
  'later',
  'please',
  'welcome',
  'greetings',
  'all',
  'everyone',
  'guys',
  'dear',
]);

const LEADING_GREETING_TOKENS = new Set<string>([
  'hi',
  'hello',
  'hey',
  'goodmorning',
  'goodafternoon',
  'goodevening',
  'goodnight',
  'goodday',
  'greetings',
  'sir',
  'madam',
  'mam',
  'maam',
  'please',
]);

export function normalizeUtterance(raw: string): NormalizedUtterance {
  const input = String(raw || '').trim();
  // Strip emoji / pictographs and normalize unicode dashes & whitespace
  let text = input
    .normalize('NFKC')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Join multi-word greetings & common shorthand/typos into canonical tokens
  text = text
    .replace(/\bgood\s*morn(?:ing|in|ng)?\b/g, 'goodmorning')
    .replace(/\bgood\s*after\s*noon\b/g, 'goodafternoon')
    .replace(/\bgood\s*even(?:ing|in|ng)?\b/g, 'goodevening')
    .replace(/\bgood\s*night\b/g, 'goodnight')
    .replace(/\bgood\s*day\b/g, 'goodday')
    .replace(/\bhow\s+(?:are|r)\s+(?:you|u)\b/g, 'howareyou')
    .replace(/\bhru\b/g, 'howareyou')
    .replace(/\bthank\s+you\b/g, 'thankyou')
    .replace(/\b(?:thx|ty|tq|tysm|thanx)\b/g, 'thanks')
    .replace(/\bgm\b/g, 'goodmorning')
    .replace(/\bga\b/g, 'goodafternoon')
    .replace(/\bge\b/g, 'goodevening')
    .replace(/\bgn\b/g, 'goodnight')
    .replace(/\b(?:hlo|helo|helloo+|hii+|heyy+|namaste|namaskaram)\b/g, 'hello')
    .replace(/\b(?:okie|okk+|okey)\b/g, 'ok');

  const cleaned = text.replace(/\s+/g, ' ').trim();
  const tokenText = cleaned
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = tokenText ? tokenText.split(' ').filter(Boolean) : [];

  return {
    raw: input,
    cleaned,
    canonical: tokens.join(' '),
    tokens,
    wordCount: tokens.length,
  };
}

export function classifySmalltalk(norm: NormalizedUtterance): SmalltalkSubtype | null {
  if (norm.tokens.length === 0 || norm.tokens.length > 8) return null;
  // Require every token to belong to the smalltalk lexicon (zero false positives on real queries)
  if (!norm.tokens.every((t) => SMALLTALK_LEXICON.has(t))) {
    return null;
  }

  // Must include at least one actual smalltalk signal (not just "all" or "rgil" or "ai")
  const hasCoreSignal = norm.tokens.some((t) =>
    [
      'hi',
      'hello',
      'hey',
      'goodmorning',
      'goodafternoon',
      'goodevening',
      'goodnight',
      'goodday',
      'morning',
      'afternoon',
      'evening',
      'night',
      'howareyou',
      'thanks',
      'thank',
      'thankyou',
      'ok',
      'okay',
      'got',
      'sure',
      'great',
      'awesome',
      'cool',
      'nice',
      'perfect',
      'wonderful',
      'noted',
      'understood',
      'bye',
      'goodbye',
      'greetings',
      'welcome',
    ].includes(t),
  );
  if (!hasCoreSignal) return null;

  if (norm.tokens.includes('howareyou')) return 'how_are_you';
  if (norm.tokens.includes('goodmorning') || norm.tokens.includes('morning')) return 'goodmorning';
  if (norm.tokens.includes('goodafternoon') || norm.tokens.includes('afternoon')) return 'goodafternoon';
  if (norm.tokens.includes('goodevening') || norm.tokens.includes('evening')) return 'goodevening';
  if (norm.tokens.includes('goodnight') || norm.tokens.includes('night')) return 'goodnight';
  if (norm.tokens.some((t) => t === 'thanks' || t === 'thank' || t === 'thankyou')) return 'thanks';
  if (norm.tokens.some((t) => t === 'bye' || t === 'goodbye')) return 'bye';
  if (
    norm.tokens.some((t) =>
      ['ok', 'okay', 'noted', 'understood', 'sure', 'great', 'awesome', 'cool', 'nice', 'perfect', 'wonderful'].includes(t),
    ) &&
    !norm.tokens.some((t) => ['hi', 'hello', 'hey', 'greetings'].includes(t))
  ) {
    return 'ack';
  }
  return 'greeting';
}

/**
 * Strips leading greeting fluff from mixed messages like "hi good evening how many students are registered"
 * so Tier 1 sees "how many students are registered".
 */
export function stripLeadingGreeting(raw: string): string {
  const trimmed = String(raw || '').trim();
  const stripped = trimmed
    .replace(
      /^(?:(?:hi+|hello+|hey+|hlo|namaste|gm|ga|ge|gn|greetings)\b[\s,!.:;-]*|(?:good\s*(?:morning|afternoon|evening|night|day))\b[\s,!.:;-]*|(?:sir|madam|mam|ma'am|assistant|rgil)\b[\s,!.:;-]*)+/i,
      '',
    )
    .trim();
  if (!stripped) return trimmed;
  // Only return stripped if remaining tokens aren't purely greeting tokens
  const check = normalizeUtterance(stripped);
  if (check.tokens.length > 0 && !check.tokens.every((t) => LEADING_GREETING_TOKENS.has(t))) {
    return stripped;
  }
  return trimmed;
}

/* ─────────────────── Conversation State & Follow-Up Resolution ─────────────────── */

export interface ContextResolution {
  isFollowUp: boolean;
  isConversationRecall: boolean;
  wantsRemainingOrNextPage: boolean;
  wantsCountOnly: boolean;
  wantsListNow: boolean;
  wantsBreakdownBy: string | null;
  wantsPrintable: boolean;
  wantsExplanationOfPrevious: boolean;
  resetContext: boolean;
  previousState: ConversationContextState | null;
  inheritedTable: DynamicTableName | null;
  inheritedConditions: DynamicFilterCondition[];
  resolvedQuery: string;
  compactHistoryText: string;
  reason: string;
}

const DEFAULT_CONTEXT_STATE: ConversationContextState = {
  lastMode: 'conversational',
  lastIntent: 'conversational',
  lastQuestion: '',
  activeTable: null,
  activeConditions: [],
  activeCourse: null,
  activeBatch: null,
  activeSemester: null,
  activeProjectionColumns: [],
  lastOffset: 0,
  lastReturnedCount: 0,
  lastTotalMatched: 0,
  topicSummary: '',
};

const COUNT_FOLLOWUP_RE =
  /^(?:(?:total\s+)?count(?:\s+please|\s+only|\s+them)?|how\s+many(?:\s+(?:total|students|rows|records|in\s+total|are\s+there|please))?|total(?:\s+count|\s+please|\s+number)?|give\s+(?:me\s+)?(?:the\s+)?(?:total\s+)?count|just\s+(?:the\s+)?count|count\s+only|number\s+of\s+(?:them|those|these))[\s?!.]*$/i;

const FILTER_REFINEMENT_START_RE =
  /^(?:only|just|now|filter|narrow|and\s+(?:only|just|in|for|from|with|without|b\.?\s*a|ll\.?\s*b|female|male|20\d{2})|what\s+about|how\s+about|among\s+(?:them|those|these)|from\s+(?:them|those|these)|of\s+(?:them|those|these)|out\s+of\s+(?:them|those|these)|within\s+(?:them|those|these)|in\s+(?:that|those|these)|for\s+(?:that|those|these)|how\s+many\s+(?:of\s+(?:them|those|these)\s+)?are\b|which\s+(?:ones|of\s+them)|exclude|without|with\s+(?:arrears|no\s+arrears|scholarship|cgpa|blood)|top\s+\d+|sort\s+by|order\s+by|group\s+by|break\s*down|compare\s+them|show\s+(?:their|those|these|them|all|remaining|next|more|only)|list\s+(?:them|those|these|their|only)|export|print)\b/i;

const TRAILING_ONLY_RE =
  /^(?:female|male|girls?|boys?|women|men|20\d{2}(?:\s*[-–—]\s*\d{2,4})?(?:\s+batch)?|b\.?\s*a\.?\s*ll\.?\s*b\.?|ll\.?\s*b\.?|oc|sc|st|ebc|bc[-\s]?[a-e]|scholarship|all[\s-]*clear|no\s+arrears|with\s+arrears|final|provisional|discontinued)\s+(?:only|please|batch\s+only)[\s?!.]*$/i;

function extractConditionsFromPayload(payload: AiAssistantResponsePayload | null): DynamicFilterCondition[] {
  if (!payload) return [];
  if (payload.contextState?.activeConditions?.length) {
    return payload.contextState.activeConditions;
  }
  const applied = payload.appliedFilters || {};
  const conds: DynamicFilterCondition[] = [];
  if (typeof applied.course === 'string') conds.push({ field: 'course', op: 'eq', value: applied.course });
  if (typeof applied.batch === 'string') conds.push({ field: 'batch', op: 'eq', value: applied.batch });
  if (typeof applied.gender === 'string') conds.push({ field: 'gender', op: 'eq', value: applied.gender });
  if (typeof applied.caste === 'string') conds.push({ field: 'caste', op: 'eq', value: applied.caste });
  if (typeof applied.district === 'string') conds.push({ field: 'district', op: 'contains', value: applied.district });
  if (typeof applied.bloodGroup === 'string') conds.push({ field: 'bloodGroup', op: 'eq', value: applied.bloodGroup });
  if (typeof applied.scholarship === 'string') conds.push({ field: 'scholarship', op: 'eq', value: applied.scholarship });
  if (typeof applied.status === 'string') conds.push({ field: 'status', op: 'eq', value: applied.status });
  if (typeof applied.minCgpa === 'number') conds.push({ field: 'cgpa', op: 'gte', value: applied.minCgpa });
  if (typeof applied.maxCgpa === 'number') conds.push({ field: 'cgpa', op: 'lte', value: applied.maxCgpa });
  if (typeof applied.minArrears === 'number') conds.push({ field: 'arrearsCount', op: 'gte', value: applied.minArrears });
  if (typeof applied.maxArrears === 'number') conds.push({ field: 'arrearsCount', op: 'lte', value: applied.maxArrears });
  return conds;
}

export function extractLatestContextState(history: AiStoredMessage[]): ConversationContextState | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role === 'assistant' && msg.payload) {
      if (msg.payload.contextState) {
        return msg.payload.contextState;
      }
      const prevUser = history
        .slice(0, i)
        .reverse()
        .find((m) => m.role === 'user');
      const conds = extractConditionsFromPayload(msg.payload);
      const courseCond = conds.find((c) => c.field === 'course');
      const batchCond = conds.find((c) => c.field === 'batch');
      const inferredTable: DynamicTableName | null =
        msg.payload.showStudentTable ||
        conds.length > 0 ||
        ['student_search', 'academic_analytics', 'data_verification', 'comparison'].includes(msg.payload.intent)
          ? 'students'
          : msg.payload.intent === 'examination_query'
            ? 'exam_schedules'
            : msg.payload.intent === 'results_analysis'
              ? 'results'
              : null;

      return {
        ...DEFAULT_CONTEXT_STATE,
        lastMode: msg.payload.mode || 'database_query',
        lastIntent: msg.payload.intent || 'student_search',
        lastQuestion: prevUser?.content || '',
        activeTable: inferredTable,
        activeConditions: conds,
        activeCourse:
          courseCond && typeof courseCond.value === 'string'
            ? (courseCond.value as 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)')
            : null,
        activeBatch: batchCond && typeof batchCond.value === 'string' ? batchCond.value : null,
        lastOffset: 0,
        lastReturnedCount: msg.payload.students?.length || 0,
        lastTotalMatched: msg.payload.totalMatchedStudents || msg.payload.students?.length || 0,
        topicSummary: (msg.payload.answer || '').slice(0, 180),
      };
    }
  }
  return null;
}

export function analyzeConversationContext(
  prompt: string,
  history: AiStoredMessage[],
): ContextResolution {
  const cleanPrompt = prompt.trim();
  const norm = normalizeUtterance(cleanPrompt);
  const low = norm.cleaned;
  const previousState = extractLatestContextState(history);

  const recentTurns = history.slice(-4);
  const compactHistoryText = recentTurns
    .map((m) => {
      const snippet = m.content.replace(/\s+/g, ' ').slice(0, 180);
      return `${m.role === 'user' ? 'Admin' : 'AI'}: ${snippet}`;
    })
    .join('\n');

  const isConversationRecall =
    /\b(?:what\s+did\s+i\s+(?:just\s+)?ask|what\s+was\s+my\s+(?:last|previous|earlier)\s+question|earlier\s+question|previous\s+message|repeat\s+(?:that|your\s+last)|summarize\s+(?:our|this)\s+(?:chat|conversation)|what\s+have\s+we\s+discussed)\b/i.test(
      low,
    );

  const resetContext =
    /\b(?:new\s+question|start\s+over|ignore\s+previous|reset\s+filters|fresh\s+search|clear\s+filters)\b/i.test(
      low,
    );

  const wantsRemainingOrNextPage =
    /\b(?:show\s+(?:remaining|rest|more|next)|next\s+\d+|remaining\s+(?:students|rows|records)|load\s+more|rest\s+of\s+them|all\s+of\s+them)\b/i.test(
      low,
    );

  const wantsCountOnly =
    COUNT_FOLLOWUP_RE.test(cleanPrompt) ||
    /\b(?:just\s+(?:the\s+)?count|count\s+only|how\s+many\s+(?:of\s+them|are\s+there|total)|total\s+count)\b/i.test(
      low,
    );

  const wantsListNow =
    /\b(?:show\s+(?:them|those|these|the\s+list|their\s+names|students)|list\s+(?:them|those|these|all)|display\s+(?:them|the\s+students)|who\s+are\s+they|names?\s+please)\b/i.test(
      low,
    );

  const wantsPrintable =
    /\b(?:printable|print\s+ready|export|download|report\s+format|make\s+(?:a\s+)?table\s+for\s+print|formatted\s+list)\b/i.test(
      low,
    );

  const wantsExplanationOfPrevious =
    /\b(?:explain\s+(?:that|this|those|above|further|more)|why\s+is\s+that|break\s+that\s+down|what\s+does\s+that\s+mean|tell\s+me\s+more\s+about\s+(?:that|this|it))\b/i.test(
      low,
    );

  let wantsBreakdownBy: string | null = null;
  const groupMatch = low.match(
    /\b(?:group|break\s*down|split|count|summarize)\s+(?:them\s+|those\s+|these\s+|it\s+)?by\s+([a-z][a-z\s]{1,24})/i,
  );
  if (groupMatch) {
    wantsBreakdownBy = groupMatch[1].trim();
  }

  const isSmalltalk = classifySmalltalk(norm) !== null;
  const clearlyNewTopic =
    resetContext ||
    isSmalltalk ||
    /\b(?:explain\s+(?:section|article|what\s+is)|what\s+is\s+(?:bns|bnss|bsa|ipc|crpc|constitution|contract\s+act|tort|writ|bar\s+council|aknu|rgil|jurisprudence)|how\s+many\s+subjects\s+(?:are\s+there\s+)?in)\b/i.test(
      low,
    );

  const hasPreviousDataContext = Boolean(
    previousState &&
      (previousState.activeTable ||
        previousState.activeConditions.length > 0 ||
        previousState.lastTotalMatched > 0 ||
        ['database_query', 'analytical', 'contextual_followup'].includes(previousState.lastMode)),
  );

  const isShortEllipticalFollowUp =
    hasPreviousDataContext &&
    !clearlyNewTopic &&
    (COUNT_FOLLOWUP_RE.test(cleanPrompt) ||
      FILTER_REFINEMENT_START_RE.test(cleanPrompt) ||
      TRAILING_ONLY_RE.test(cleanPrompt) ||
      wantsRemainingOrNextPage ||
      wantsListNow ||
      Boolean(wantsBreakdownBy) ||
      (norm.wordCount <= 6 &&
        /\b(?:them|those|these|that|above|previous|same|remaining|only|just|female|male|girls|boys|batch|20\d{2}|b\.?\s*a|ll\.?\s*b|arrears|scholarship|cgpa|count|total|top|sort|print|export)\b/i.test(
          low,
        )));

  const isFollowUp =
    !isConversationRecall &&
    !clearlyNewTopic &&
    Boolean(previousState) &&
    (isShortEllipticalFollowUp || wantsExplanationOfPrevious || (wantsPrintable && hasPreviousDataContext));

  const inheritedTable: DynamicTableName | null =
    isFollowUp && previousState ? previousState.activeTable || 'students' : null;
  const inheritedConditions: DynamicFilterCondition[] =
    isFollowUp && previousState ? [...previousState.activeConditions] : [];

  let resolvedQuery = cleanPrompt;
  let reason = 'Standalone message';

  if (isConversationRecall) {
    reason = 'User asked to recall or summarize prior conversation turns.';
  } else if (isFollowUp && previousState) {
    const condDesc = inheritedConditions
      .map((c) => `${c.field} ${c.op}${c.value !== undefined ? ` ${String(c.value)}` : ''}`)
      .join(', ');
    resolvedQuery = `${cleanPrompt} [Follow-up on table=${inheritedTable || 'students'}${condDesc ? `; active filters: ${condDesc}` : ''}]`;
    reason = `Follow-up refining previous ${inheritedTable || 'students'} context${condDesc ? ` (${condDesc})` : ''}.`;
  }

  return {
    isFollowUp,
    isConversationRecall,
    wantsRemainingOrNextPage,
    wantsCountOnly,
    wantsListNow,
    wantsBreakdownBy,
    wantsPrintable,
    wantsExplanationOfPrevious,
    resetContext,
    previousState,
    inheritedTable,
    inheritedConditions,
    resolvedQuery,
    compactHistoryText,
    reason,
  };
}

/**
 * Merges new follow-up filter conditions with previously active conditions.
 * Same-field updates (e.g., switching batch or course or gender) replace the old condition on that field,
 * while orthogonal filters (e.g., adding "female only" or "only 2024 batch") narrow the previous set.
 */
export function mergeConditionsWithContext(
  previousConditions: DynamicFilterCondition[],
  newConditions: DynamicFilterCondition[],
): DynamicFilterCondition[] {
  const merged = new Map<string, DynamicFilterCondition>();
  for (const c of previousConditions) {
    const key = `${c.field.toLowerCase()}::${c.op === 'gte' || c.op === 'gt' ? 'min' : c.op === 'lte' || c.op === 'lt' ? 'max' : 'val'}`;
    merged.set(key, c);
  }
  for (const c of newConditions) {
    const key = `${c.field.toLowerCase()}::${c.op === 'gte' || c.op === 'gt' ? 'min' : c.op === 'lte' || c.op === 'lt' ? 'max' : 'val'}`;
    // When switching arrears direction (e.g. from >0 to =0 or vice versa), clear old arrearsCount predicates
    if (c.field.toLowerCase() === 'arrearscount') {
      for (const k of Array.from(merged.keys())) {
        if (k.startsWith('arrearscount::')) merged.delete(k);
      }
      if (c.op === 'eq' && Number(c.value) === 0) {
        merged.delete('status::val');
      }
    }
    merged.set(key, c);
  }
  return Array.from(merged.values());
}

export function buildNextContextState(options: {
  mode: AiResponseMode;
  intent: AiIntentCategory;
  question: string;
  previousState: ConversationContextState | null;
  bundles: ToolExecutionBundle[];
  answerPreview: string;
}): ConversationContextState {
  const { mode, intent, question, previousState, bundles, answerPreview } = options;

  const activeDynamic = bundles.find((b) => b.appliedDynamicQuery)?.appliedDynamicQuery || null;
  const studentBundle = bundles.find((b) => (b.students && b.students.length > 0) || b.totalMatchedStudents !== undefined);

  const conditions = activeDynamic?.conditions
    ? [...activeDynamic.conditions]
    : mode === 'contextual_followup' && previousState
      ? [...previousState.activeConditions]
      : previousState && mode === 'conversational'
        ? [...previousState.activeConditions]
        : [];

  const activeTable: DynamicTableName | null =
    activeDynamic?.table ||
    (studentBundle ? 'students' : null) ||
    (mode === 'contextual_followup' || mode === 'conversational' ? previousState?.activeTable || null : null);

  const courseCond = conditions.find((c) => c.field === 'course');
  const batchCond = conditions.find((c) => c.field === 'batch');

  return {
    lastMode: mode,
    lastIntent: intent,
    lastQuestion: question.slice(0, 240),
    activeTable,
    activeConditions: conditions,
    activeCourse:
      courseCond && typeof courseCond.value === 'string'
        ? (courseCond.value as 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)')
        : mode === 'contextual_followup' || mode === 'conversational'
          ? previousState?.activeCourse || null
          : null,
    activeBatch:
      batchCond && typeof batchCond.value === 'string'
        ? batchCond.value
        : mode === 'contextual_followup' || mode === 'conversational'
          ? previousState?.activeBatch || null
          : null,
    activeSemester:
      mode === 'contextual_followup' || mode === 'conversational'
        ? previousState?.activeSemester || null
        : null,
    activeProjectionColumns:
      activeDynamic?.projectionColumns || previousState?.activeProjectionColumns || [],
    lastOffset: activeDynamic?.offset ?? 0,
    lastReturnedCount: studentBundle?.students?.length ?? previousState?.lastReturnedCount ?? 0,
    lastTotalMatched:
      studentBundle?.totalMatchedStudents ??
      studentBundle?.students?.length ??
      previousState?.lastTotalMatched ??
      0,
    topicSummary: answerPreview.replace(/\s+/g, ' ').slice(0, 220),
  };
}

export function runConversationRecallTool(history: AiStoredMessage[]): ToolExecutionBundle {
  const userMessages = history.filter((m) => m.role === 'user');
  if (userMessages.length === 0) {
    return {
      tool: 'conversation_recall',
      ok: true,
      summary: 'This is the start of our conversation — there are no earlier questions in this thread yet.',
      sources: [],
      rawContextForLlm: 'No previous conversation turns.',
    };
  }

  const lastUser = userMessages[userMessages.length - 1];
  const recentPairs = history.slice(-6).map((m) => ({
    role: m.role === 'user' ? 'Administrator' : 'Assistant',
    message: m.content.replace(/\s+/g, ' ').slice(0, 160),
    intent: m.intent || '—',
  }));

  const summary =
    userMessages.length === 1
      ? `Your previous question in this conversation was: **"${lastUser.content}"**.`
      : `Your most recent question was: **"${lastUser.content}"**. Across this thread, you have asked **${userMessages.length}** question(s).`;

  return {
    tool: 'conversation_recall',
    ok: true,
    summary,
    tables: [
      {
        title: 'Recent Conversation History',
        subtitle: `Showing last ${recentPairs.length} message(s) in this thread`,
        columns: [
          { key: 'role', label: 'Speaker' },
          { key: 'message', label: 'Message' },
          { key: 'intent', label: 'Mode / Intent' },
        ],
        rows: recentPairs,
        collapsible: true,
        defaultExpanded: true,
      },
    ],
    sources: [
      {
        id: 'src_conv_history',
        title: 'Current Conversation Thread',
        sourceType: 'conversation',
        detail: `${history.length} stored message(s)`,
        confidence: 1,
      },
    ],
    rawContextForLlm: recentPairs.map((r) => `${r.role}: ${r.message}`).join('\n'),
  };
}

export type { AiAssistantResponsePayload };
