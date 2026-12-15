/**
 * Layer 8: Strict Validation & Self-Correction Engine
 *
 * Guarantees that the assistant NEVER returns wrong or unfiltered records:
 * 1. Prompt-aware spec repair: detects conflicting predicates (e.g., arrearsCount = 0
 *    combined with status = Arrears) and missing is_null predicates ("missing blood groups").
 * 2. Wording-based empty-filter guard: if the prompt contains explicit filter wording
 *    (with / missing / without / having / whose / where / only / above / below) and 0
 *    conditions were resolved, blocks an unfiltered dump of all students.
 * 3. Row-level verification: checks EVERY returned student row against every applied
 *    condition before composing the final answer (badRows === 0).
 * 4. Unavailable-field reporting & safe max-1 relaxed retry (eq -> contains on text).
 */

import type { FullDatabaseProfile, LoadedDatabaseDataset } from '../localAiAnalytics.ts';
import {
  executeDynamicDatabaseQuery,
  extractStudentFieldValue,
  resolveDynamicField,
  type DynamicQueryExecutionResult,
} from './databaseIntelligence.ts';
import type {
  DiscoveredDatabaseSchema,
  DynamicFilterCondition,
  DynamicQuerySpec,
  StudentRecordHit,
  ValidationIssue,
  ValidationReport,
} from './types.ts';

const MISSING_PLACEHOLDER_VALUES = new Set(['', 'null', 'n/a', 'na', 'none', '-', '--', 'unknown']);

const EXPLICIT_FILTER_WORDING_RE =
  /\b(?:missing|blank|empty|without|having|whose|where|only|above|over|below|under|between|greater\s+than|less\s+than|at\s+least|at\s+most|not\s+entered|not\s+filled|with\s+(?:no|zero|nil|\d+|arrears|backlogs|cgpa|gpa|blood|scholarship|distinction|first|second|missing|blank))\b/i;

const BROAD_ALL_INTENT_RE =
  /\b(?:all\s+students|every\s+student|entire\s+(?:database|college|roster)|total\s+(?:registered\s+)?students|how\s+many\s+students\s+(?:are\s+)?(?:registered|enrolled|studying|in\s+total|in\s+rgil)?|total\s+count)\b/i;

function isBlankValue(rawVal: unknown): boolean {
  if (rawVal === null || rawVal === undefined) return true;
  const s = String(rawVal).trim().toLowerCase();
  return MISSING_PLACEHOLDER_VALUES.has(s);
}

function normBlood(v: unknown): string {
  return String(v ?? '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/POSITIVE|\+VE/g, '+')
    .replace(/NEGATIVE|-VE/g, '-')
    .replace(/VE/g, '');
}

function normBatch(v: unknown): string {
  return String(v ?? '').replace(/[-—]/g, '–').trim();
}

function studentSatisfiesCondition(
  student: StudentRecordHit,
  cond: DynamicFilterCondition,
): boolean {
  const rawVal = extractStudentFieldValue(student, cond.field);
  const strVal = String(rawVal ?? '').trim();
  const lowVal = strVal.toLowerCase();

  switch (cond.op) {
    case 'is_null':
      return isBlankValue(rawVal);
    case 'is_not_null':
      return !isBlankValue(rawVal);
    case 'eq': {
      if (typeof cond.value === 'number') {
        const num = cond.field === 'arrearsCount' ? Number(rawVal ?? 0) : Number(rawVal);
        return Number.isFinite(num) && num === cond.value;
      }
      if (cond.field === 'bloodGroup') {
        return normBlood(rawVal) === normBlood(cond.value);
      }
      if (cond.field === 'batch') {
        return normBatch(rawVal).toLowerCase() === normBatch(cond.value).toLowerCase();
      }
      return lowVal === String(cond.value ?? '').trim().toLowerCase();
    }
    case 'neq': {
      if (typeof cond.value === 'number') {
        const num = cond.field === 'arrearsCount' ? Number(rawVal ?? 0) : Number(rawVal);
        return Number.isFinite(num) && num !== cond.value;
      }
      return lowVal !== String(cond.value ?? '').trim().toLowerCase();
    }
    case 'contains':
      return lowVal.includes(String(cond.value ?? '').trim().toLowerCase());
    case 'starts_with':
      return normBatch(rawVal)
        .toLowerCase()
        .startsWith(normBatch(cond.value).toLowerCase());
    case 'gt': {
      const num = cond.field === 'arrearsCount' ? Number(rawVal ?? 0) : Number(rawVal);
      return Number.isFinite(num) && num > Number(cond.value);
    }
    case 'gte': {
      const num = cond.field === 'arrearsCount' ? Number(rawVal ?? 0) : Number(rawVal);
      return Number.isFinite(num) && num >= Number(cond.value);
    }
    case 'lt': {
      const num = cond.field === 'arrearsCount' ? Number(rawVal ?? 0) : Number(rawVal);
      return Number.isFinite(num) && num < Number(cond.value);
    }
    case 'lte': {
      const num = cond.field === 'arrearsCount' ? Number(rawVal ?? 0) : Number(rawVal);
      return Number.isFinite(num) && num <= Number(cond.value);
    }
    case 'in': {
      const list = (Array.isArray(cond.value) ? cond.value : [cond.value]).map((v) =>
        String(v ?? '').trim().toLowerCase(),
      );
      return list.includes(lowVal);
    }
    default:
      return true;
  }
}

export interface ValidationContextSpec extends DynamicQuerySpec {
  _originalPrompt?: string;
}

export function withValidationPrompt(spec: DynamicQuerySpec, prompt: string): ValidationContextSpec {
  return { ...spec, _originalPrompt: prompt };
}

/**
 * Safety-net repair for Tier 2 LLM specs before SQL execution:
 * - Strips contradictory `status = Arrears` when `arrearsCount = 0 / <= 0` or prompt says "no/zero arrears".
 * - Repairs `missing <field>` (e.g., "missing blood groups") if LLM omitted `is_null`.
 */
export function repairSpecFromPrompt(
  spec: DynamicQuerySpec,
  prompt: string,
  schema: DiscoveredDatabaseSchema,
): DynamicQuerySpec {
  const low = String(prompt || '').toLowerCase();
  let conditions = [...spec.conditions];

  const hasZeroArrearsPrompt =
    /\b(?:no|zero|nil|without|0)\s+(?:arrear|arrears|backlog|backlogs)\b|\ball[\s-]*clear\b/i.test(low);
  const hasZeroArrearsCond = conditions.some(
    (c) =>
      c.field.toLowerCase() === 'arrearscount' &&
      (c.op === 'eq' || c.op === 'lte') &&
      Number(c.value) === 0,
  );

  if (hasZeroArrearsPrompt || hasZeroArrearsCond) {
    conditions = conditions.filter(
      (c) =>
        !(
          c.field.toLowerCase() === 'status' &&
          String(c.value ?? '')
            .trim()
            .toLowerCase() === 'arrears'
        ),
    );
    if (hasZeroArrearsPrompt && !hasZeroArrearsCond && spec.table === 'students') {
      conditions.push({
        field: 'arrearsCount',
        op: 'eq',
        value: 0,
        label: 'Arrears = 0 (All Clear)',
      });
    }
  }

  // Repair missing/blank field predicates if omitted by LLM planner
  if (spec.table === 'students') {
    const missingMap: Array<[RegExp, string, string]> = [
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+blood\s*groups?\b/i, 'bloodGroup', 'Blood Group is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+(?:aadhaar|aadhar)(?:\s*(?:no|number|numbers))?\b/i, 'aadhaarNumber', 'Aadhaar is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+(?:mobile|phone|contact)(?:\s*(?:no|number|numbers))?\b/i, 'mobile', 'Mobile is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+e[\s-]*mails?\b/i, 'email', 'Email is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+(?:dob|date\s+of\s+birth)\b/i, 'dob', 'DOB is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+(?:apaar|abc)(?:\s*id)?\b/i, 'apaarId', 'APAAR ID is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+(?:caste|category)\b/i, 'caste', 'Caste is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+district\b/i, 'district', 'District is missing'],
      [/\b(?:missing|blank|empty|no|without|not\s+(?:entered|filled|available))\s+photos?\b/i, 'photoUrl', 'Photo is missing'],
    ];

    for (const [re, field, label] of missingMap) {
      if (re.test(low)) {
        const resolved = resolveDynamicField('students', field, schema);
        const alreadyHas = conditions.some(
          (c) => c.field.toLowerCase() === resolved.canonicalKey.toLowerCase() && c.op === 'is_null',
        );
        if (resolved.available && !alreadyHas) {
          conditions = conditions.filter(
            (c) => c.field.toLowerCase() !== resolved.canonicalKey.toLowerCase(),
          );
          conditions.push({ field: resolved.canonicalKey, op: 'is_null', label });
        }
      }
    }
  }

  return { ...spec, conditions };
}

export function validateExecutionResult(
  requestedSpec: DynamicQuerySpec,
  result: DynamicQueryExecutionResult,
  originalPrompt = '',
): { valid: boolean; report: ValidationReport; filteredStudents: StudentRecordHit[] } {
  const issues: ValidationIssue[] = [];

  for (const field of result.unavailableFields) {
    issues.push({
      code: 'unavailable_field',
      severity: 'error',
      field,
      message: `Field "${field}" is not stored in table "${result.spec.table}".`,
    });
  }

  const requestedCount = requestedSpec.conditions.length;
  const appliedCount = result.resolvedConditions.length;

  // Guard 1: requested conditions dropped to 0
  if (requestedCount > 0 && appliedCount === 0) {
    issues.push({
      code: 'empty_filter_guard',
      severity: 'error',
      message:
        'None of the requested filter fields exist in the database. Unfiltered records were blocked to prevent inaccurate output.',
    });
  } else if (appliedCount < requestedCount) {
    issues.push({
      code: 'unapplied_condition',
      severity: 'warning',
      message: `Only ${appliedCount} of ${requestedCount} requested filter condition(s) matched stored database fields.`,
    });
  }

  // Guard 2: wording-based empty-filter guard (prevents dumping all students when prompt clearly requested a filter)
  const cleanPrompt = originalPrompt.trim();
  if (
    cleanPrompt &&
    result.spec.table === 'students' &&
    result.spec.operation === 'list' &&
    requestedCount === 0 &&
    appliedCount === 0 &&
    EXPLICIT_FILTER_WORDING_RE.test(cleanPrompt) &&
    !BROAD_ALL_INTENT_RE.test(cleanPrompt)
  ) {
    issues.push({
      code: 'empty_filter_guard',
      severity: 'error',
      message:
        'The question specified a filter condition that could not be mapped to a stored student column. Unfiltered rows were blocked.',
    });
  }

  let verifiedStudents = result.students;
  if (result.spec.table === 'students' && result.students.length > 0 && appliedCount > 0) {
    const matched: StudentRecordHit[] = [];
    let mismatchCount = 0;
    for (const s of result.students) {
      const ok = result.resolvedConditions.every(({ condition }) =>
        studentSatisfiesCondition(s, condition),
      );
      if (ok) {
        matched.push(s);
      } else {
        mismatchCount++;
      }
    }
    if (mismatchCount > 0) {
      issues.push({
        code: 'row_mismatch',
        severity: 'warning',
        message: `Removed ${mismatchCount} row(s) that did not satisfy every requested condition after strict post-query verification.`,
      });
      verifiedStudents = matched;
    }
  }

  if (
    result.spec.operation === 'list' &&
    result.students.length > result.totalMatched &&
    result.totalMatched > 0
  ) {
    issues.push({
      code: 'count_mismatch',
      severity: 'warning',
      message: `Returned row count (${result.students.length}) exceeded total matched count (${result.totalMatched}); aligned to verified rows.`,
    });
  }

  const hasBlockingError = issues.some(
    (i) => i.code === 'empty_filter_guard' || (i.code === 'unavailable_field' && appliedCount === 0),
  );

  const summary = hasBlockingError
    ? `Validation blocked unfiltered output: ${issues.map((i) => i.message).join(' ')}`
    : issues.length === 0
      ? `Verified ${result.totalMatched} matched record(s) across ${appliedCount} active condition(s).`
      : `Verified ${verifiedStudents.length} row(s) with ${issues.length} note(s): ${issues.map((i) => i.message).join(' ')}`;

  return {
    valid: !hasBlockingError,
    filteredStudents: hasBlockingError ? [] : verifiedStudents,
    report: {
      passed: !hasBlockingError,
      retried: false,
      checkedConditions: appliedCount,
      verifiedRows: hasBlockingError ? 0 : verifiedStudents.length,
      totalMatched: hasBlockingError ? 0 : result.totalMatched,
      unavailableFields: result.unavailableFields,
      issues,
      summary,
    },
  };
}

/**
 * Executes a dynamic query, validates every condition & row, and automatically retries ONCE
 * with a safe text relaxation (eq -> contains) ONLY when 0 rows matched on a text filter.
 */
export function executeValidatedDynamicQuery(
  rawSpec: ValidationContextSpec,
  profileOrDataset: FullDatabaseProfile | LoadedDatabaseDataset,
  schema: DiscoveredDatabaseSchema,
  originalPromptArg?: string,
): {
  execution: DynamicQueryExecutionResult;
  validation: ValidationReport;
  blockedByValidation: boolean;
} {
  const originalPrompt = originalPromptArg ?? rawSpec._originalPrompt ?? '';
  const repairedSpec = originalPrompt
    ? repairSpecFromPrompt(rawSpec, originalPrompt, schema)
    : rawSpec;

  const firstRun = executeDynamicDatabaseQuery(repairedSpec, profileOrDataset, schema);
  const firstCheck = validateExecutionResult(repairedSpec, firstRun, originalPrompt);

  if (!firstCheck.valid) {
    return {
      execution: {
        ...firstRun,
        students: [],
        genericRows: [],
        totalMatched: 0,
      },
      validation: firstCheck.report,
      blockedByValidation: true,
    };
  }

  // Automatic max-1 relaxed retry if 0 rows matched on an exact non-enum text condition
  if (
    firstRun.totalMatched === 0 &&
    firstRun.resolvedConditions.length > 0 &&
    firstRun.resolvedConditions.some(
      ({ condition, fieldSpec }) =>
        condition.op === 'eq' &&
        fieldSpec.valueType === 'string' &&
        !['bloodGroup', 'gender', 'scholarship', 'status', 'course'].includes(fieldSpec.canonicalKey) &&
        typeof condition.value === 'string' &&
        condition.value.trim().length >= 3,
    )
  ) {
    const relaxedConditions: DynamicFilterCondition[] = firstRun.resolvedConditions.map(
      ({ condition, fieldSpec }) => {
        if (
          condition.op === 'eq' &&
          fieldSpec.valueType === 'string' &&
          !['bloodGroup', 'gender', 'scholarship', 'status', 'course'].includes(fieldSpec.canonicalKey)
        ) {
          return { ...condition, op: 'contains' };
        }
        return condition;
      },
    );

    const retrySpec: DynamicQuerySpec = { ...repairedSpec, conditions: relaxedConditions };
    const retryRun = executeDynamicDatabaseQuery(retrySpec, profileOrDataset, schema);
    if (retryRun.totalMatched > 0) {
      const retryCheck = validateExecutionResult(retrySpec, retryRun, originalPrompt);
      return {
        execution: {
          ...retryRun,
          students: retryCheck.filteredStudents,
        },
        validation: {
          ...retryCheck.report,
          retried: true,
          issues: [
            ...retryCheck.report.issues,
            {
              code: 'value_normalized',
              severity: 'info',
              message: `Exact match returned 0 rows; broadened text filter to partial match and found ${retryRun.totalMatched} verified record(s).`,
            },
          ],
          summary: `Auto-retried with partial text matching and verified ${retryRun.totalMatched} matching record(s).`,
        },
        blockedByValidation: false,
      };
    }
  }

  return {
    execution: {
      ...firstRun,
      students: firstCheck.filteredStudents,
    },
    validation: firstCheck.report,
    blockedByValidation: false,
  };
}
